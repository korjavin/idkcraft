'use strict'

// Goal arbiter for epic rw4 (bot builds itself a house): goal facts, the
// step menu with per-step feasibility, a reference FSM, and the decision
// point. A goal step IS a BEHAVIOURS action, so applyDecision, the decision
// line and the decisions metric work unchanged. Later beads register their
// behaviour under the step key in BEHAVIOURS — goal.js does not change for
// that; a step runs only while registered (see registered()).
//
// Step lifecycle: decide() picks a step and marks it running; the behaviour
// reports completion via ctx.stepStatus = 'done' | 'failed:<reason>'.
// Model choice (bead .6) asks at the same decision points with the FSM as
// fallback and disagreement reference, exactly like hybridBrain.

const { countItems, wornItems, HOSTILE_NAMES } = require('./perception')
const { orderedFarmPending, hiddenFarmThreat, coveredWorkThreat, coveredDayThreat, coveredOnRoute } = require('./farm-order')
const Vec3 = require('vec3')
const buildMod = require('./behaviours/build')
const forageMod = require('./behaviours/forage')
const deliverMod = require('./behaviours/deliver')
const stockpileMod = require('./behaviours/stockpile')
const PLANK_COUNT = buildMod.PLANK_COUNT
const metrics = require('./metrics')
const residence = require('./residence')
const { recordAttempt, markAttemptStart } = require('./stall-state')
const { failReason, isFinished, stepGen, nextStepGen, chatStep, STEP_CHAT_SAME_MS, stepDone, stepFailed } = require('./step')
const waits = require('./wait')
const { LOW_HP_GATE_MS, LOW_HP_GAP_MS, needsFood, lowHpNoFood, lowHpGated } = require('./health-gate')

// House budget and bounded-hold windows live in the leaf budget.js
// (oqul.3) so behaviours read them without loading goal; re-exported here.
const { NEED_LOGS, NEED_PLANKS, NEED_PLANKS_V1, CASTLEFETCH_RETRY_MS, CASTLEFETCH_PARK_FAILS, FORAGE_RETRY_MS, BUILD_RETRY_MS, IDLE_RETRY_MS } = require('./budget')
// Home/site geometry and the gather retry policy live in the leaves site.js
// and holds.js (oqul.4); the exported names are re-exported here.
const { needPlanks, makeHome, siteFor, skySiteNear, isV2House, timeWord } = require('./site')
const { REFAIL_DIST, gatherFailedHolds } = require('./holds')
const { PARK_FORAGE_RADIUS, castleFirst, homeLegVetoed, taskParked, houseOrderPending, towerCleanup } = require('./vetoes') // oqul.11: moved out for forage/stockpile
const packFull = (bot, ctx) => stockpileMod.packFull(bot, ctx) // oqul.12: lives with roomForDrop in stockpile

// Night-hurt hold (ck3): low health (the goalText 'health=low' bucket) at
// night keeps the bot off the outdoor work — prod died twice at the site
// building at 2 hp next to zombies. Both inputs are in goalText, so the
// first hurt night tick re-decides a sticky build/gather.
// ponytail: no hostile check — night spawns them anyway; add one if
// hurt-night idling ever costs real work.
function nightHurt(facts) {
  return facts.time === 'night' && facts.health < 6
}

// Wood ceiling read (g0z.26): stockpile owns the rule; fail-open false, the
// old behaviour.
function woodCapped(bot, ctx) {
  try {
    return !!stockpileMod.woodCapped(bot, ctx)
  } catch (_) {
    return false
  }
}

// Unbuilt house site (idkcraft-vmzq.65): the build order the stranded
// walk-out serves — player-set (`build here`) or self-chosen alike.
// Strict built===false like explore's taskActive: anchor-only fixtures
// (built undefined) stay unbound.
function houseSiteActive(ctx) {
  try {
    const home = ctx && ctx.home
    return !!(home && home.site && typeof home.site.x === 'number' && home.built === false)
  } catch (_) {
    return false
  }
}

// Step menu: feasible(facts, bot, ctx) means the step can make progress NOW
// (not just ever). Most steps read facts only; build also scans the home
// site through the bot. Registration (BEHAVIOURS[name]) is checked
// separately in decide().
// chat() is the one line the bot says on taking the step (owner rule: the
// bot always announces what it does).
const MENU = {
  stay: {
    // Dusk counts, not just night: a gohome that finishes at dusk must hand
    // off to stay, never to a rest that roams out of the closed house
    // (revmux 01-review loop+goal-3).
    feasible: (facts) => facts.time !== 'day' && facts.home === 'built' && facts.inside === 'yes',
    chat: () => 'on my own: staying inside till morning',
    verb: 'staying inside',
  },
  gohome: {
    // Night-far (ipn.12): at night a far march is a death march — shelter
    // owns it (see nightFarFromHome). At dusk the knock-off beats
    // castle-first (vd93, owner 2026-10-28): an active castle no longer
    // holds the bot at the site in knock-off range — it walks home and
    // the stay step runs the a8rb sleep chain. Night keeps the old guards
    // (far = shelter, latched = shelter, at the castle = shelter). A cave
    // start marches like before (the walk fails, latches, and hands to
    // the climb leg below — no detour through the castle costs the dusk).
    feasible: (facts, bot, ctx) => (facts.time === 'dusk' || facts.time === 'night') && facts.home === 'built' && facts.inside === 'no' &&
      !(facts.time === 'night' && nightFarFromHome(bot, ctx)) &&
      // Castle band (g0z.57): by the castle with a home in walking range
      // the bot keeps heading in — no latch, no castle-night shelter.
      (castleBandHome(bot, ctx) || (!gohomeLatched(ctx, bot) &&
        ((facts.time === 'dusk' && duskKnockoff(bot, ctx)) || (!castleNight(bot, ctx) && !castleSiteNight(bot, ctx))))),
    chat: () => 'on my own: heading home',
    verb: 'heading home',
  },
  shelter: {
    // Night shelter (ipn.12): the night-far complement of gohome — pillar
    // up and hold where you are till dawn instead of marching the dark.
    // Castle night (g0z.21): at the far castle it shelters from dusk on.
    // Castle site (vmzq.19): with an active castle and the bot away from
    // home it shelters from dusk anywhere — mid-map it pillars in place —
    // and the built-home gate lifts (an unbuilt far house still shelters).
    // Dusk dig-up (vmzq.50): underground and displaced at dusk the climb
    // runs first — sheltering in a cave pillars head-blocked and digs
    // undiggable (run8 16:13). Night keeps shelter (vmzq.48 owns it).
    // Homeless night (neuc.65.3): no built home (none or an unbuilt site)
    // and no castle residence — the home gate is shelterFits' now; the
    // floor of an unbuilt site is no inside (no walls, no roof).
    feasible: (facts, bot, ctx) => (facts.inside === 'no' || facts.home !== 'built') && shelterFits(facts, bot, ctx) && !duskClimbOut(facts, bot, ctx),
    chat: () => 'on my own: sheltering here till dawn',
    verb: 'sheltering till dawn',
  },
  gocastle: {
    // Return-to-site (idkcraft-vmzq.50): displaced past GOSITE_DIST from
    // an active castle, walk back on the surface instead of working from
    // afar — run8 respawned 400 off and the castle/castlefetch far legs
    // walked the raw digging route through caves (drowned y11, creeper)
    // and ended stuck sheltering 450 off. Day only (the night steps own
    // the dark); at dusk only the climb-out leg runs. No kit gate: a
    // fresh respawn walks with an empty pack.
    feasible: (facts, bot, ctx) => gocastleGo(facts, bot, ctx),
    chat: () => 'on my own: returning to the castle site',
    verb: 'returning to the castle',
  },
  craft: {
    // Batch gate: a full NEED_LOGS load crafts at once. Starting on the first
    // picked-up log would preempt gather with a chat line per log.
    // The door needs a placed table (bot.craft requires the block): without
    // one the step could neither progress nor finish, churning done forever.
    // Frame logs (g0z.12): while the castle's next cell is a Fachwerk beam
    // the logs ARE the castle batch — a full load must not turn to planks.
    // Same while blocked on the frame kind (g0z.23 follow-up): the word is
    // 'blocked', but the fetched logs are still logs the castle needs.
    // Wood ceiling (g0z.26): past the cap a full load no longer converts —
    // the planks would pile past what the castle needs (prod: 700 in 11
    // slots). Table/door branches are unaffected (they spend planks).
    feasible: (facts, bot, ctx) => {
      // A house park does not veto crafting (owner 2026-11-18): planks/kit
      // are what unblock the parked house.
      // qxql.2 core-1: reason-scoped — only the kit path (batch converting
      // a chopped load, table branch arming equip) runs on unbuilt homes;
      // the door branch and a finished kit read as home-budget and wait.
      if (houseChainVetoed(ctx) && !kitCraftGo(facts, bot, ctx)) return false
      if (houseChainVetoed(ctx)) {
        return ((facts.logs >= NEED_LOGS && !woodCapped(bot, ctx) && !String(facts.castle).startsWith('frame-') &&
          !(facts.castle === 'blocked' && ctx && ctx.castleWord && ctx.castleWord.kind === 'frame')) || (facts.maxPlanks >= 4 && facts.table === 0 && ((!facts.tablePlaced && !facts.houseTable) || facts.tableOwed)))
      }
      return ((facts.logs >= NEED_LOGS && !woodCapped(bot, ctx) && !String(facts.castle).startsWith('frame-') &&
        !(facts.castle === 'blocked' && ctx && ctx.castleWord && ctx.castleWord.kind === 'frame')) || (facts.maxPlanks >= 4 && facts.table === 0 && ((!facts.tablePlaced && !facts.houseTable) || facts.tableOwed)) || (facts.maxPlanks >= 6 && facts.door === 0 && facts.tablePlaced &&
          buildMod.houseDoorOwed(bot, ctx?.home, ctx?.buildSkip)))
    },
    chat: () => 'on my own: crafting planks and tools',
    verb: 'crafting',
  },
  equip: {
    // Starter-kit rebuild (atl.6, owner): pickaxe -> sword first (they need
    // sticks-or-planks-or-logs plus a table, inventory or placed), scaffold
    // blocks only once geared (they dig by hand). Blocks alone never preempt
    // early gather: a fresh bot chops first, digs later.
    // x15: a wooden/golden pickaxe is an unfinished kit while the stone
    // chain is on hand and the behaviour's own table probe passes — the
    // gate and the behaviour share that probe, so a ghost or unloaded
    // claim only digs scaffold (or reads kit-complete) instead of
    // diverting into an instant-done re-pick loop (revmux 01).
    feasible: (facts, bot, ctx) => {
      // Same-reason day latch (ipn.11, beds sheepLatched mirror): a repeated
      // identical failure yields the rest of the day (gear starves otherwise).
      try { if (require('./behaviours/equip').equipLatched(ctx, bot)) return false } catch (_) { /* unlatched */ }
      if (facts && facts.rearm) return true // vmzq.37 pickless castle, buried
      const upgrade = equipUpgradeDue(bot, ctx)
      if ((facts.sword || 0) <= 0 || (facts.pickaxe || 0) <= 0 || upgrade) {
        if (!upgrade && !equipWant(facts)) return false
        if ((facts.table || 0) <= 0 && !facts.tablePlaced && !facts.houseTable) return false // standing house table: craft will not build another
        // The house table first (h9z): while build can lay the site table,
        // the table item belongs to build — placing roadside instead would
        // eat the item build needs and strand the house (prod: 153 planks,
        // home=site, door=yes, no table, equip failing no-table on a ghost
        // claim while forage looped as the only option).
        if ((facts.table || 0) > 0 && tableYieldToBuild(facts, bot, ctx)) return false
        return true
      }
      // Deferred require (same cycle as registered() below): goal.js loads
      // inside the equip->craft->goal chain, so the mark is read at decide()
      // time, never at load time.
      const equip = require('./behaviours/equip')
      if ((facts.scaffold || 0) < equip.SCAFFOLD_LOW && !equip.deferScaffold(ctx)) return true
      // Craftable armor (any tier the pack's materials make) with a table to hand.
      return ((facts.table || 0) > 0 || !!facts.tablePlaced || !!facts.houseTable) && !!require('./behaviours/fight').armorCraftable(bot)
    },
    chat: () => 'on my own: rearming tools and blocks',
    verb: 'rearming',
  },
  build: {
    // Batch gate (bead .4): build proceeds in batches — start (or resume)
    // with a batch of up to 16 planks on hand, then back to gather/craft.
    // A finished door/table needs its item, not loose planks, so a zero
    // plank remainder passes with any plank count. Skipped (given-up) cells
    // count as done, the same as in the build behaviour.
    feasible: (facts, bot, ctx) => {
      // Castle first (vmzq.19): an active castle vetoes the house build,
      // and an L2 park keeps the veto past the task radius (R2 minor 3).
      if (castleFirst(ctx, 'build') || castleParkLeash(ctx)) return false
      // Parked house (vmzq.3): the L2 episode vetoes the house chain —
      // the bot does side work instead until resume.
      if (ctx && ctx.home && ctx.home.parked) return false
      if (buildHeld(ctx)) return false // 67z3: pace failed builds past facts drift
      if (nightHurt(facts)) return false
      const home = ctx && ctx.home
      if (!home && !(bot && bot.spawnPoint)) return false
      // Skip retry (revmux 01 core-4): re-probe stamped skips past the
      // window — a restored stale skip drops on the first decide, so a
      // deploy heals stale holes like the pre-persistence code did.
      try { buildMod.pruneBuildSkips(ctx) } catch (_) { /* prune best-effort */ }
      // Last-pass retry (6x7.20): with every other cell standing this gate
      // reads the holes as given up and never re-picks build, so the
      // build-side retry alone never runs (rig: TIMEOUT over one skip).
      try {
        if (home && home.site && buildMod.nextCellIdx(bot, home, ctx.buildSkip, ctx) < 0 && !buildMod.isComplete(bot, home)) buildMod.retrySkipsOnce(ctx)
      } catch (_) { /* retry best-effort */ }
      // No scannable origin (no home yet, or a home without site): nothing
      // is verifiable, so the whole wall+roof count counts.
      if (!home || !home.site) return facts.planks >= Math.min(PLANK_COUNT, 16)
      let planks = 0
      let other = 0
      try {
        const skip = new Set(Array.isArray(ctx.buildSkip) ? ctx.buildSkip : [])
        const plan = buildMod.blueprintFor(home)
        for (let i = 0; i < plan.length; i++) {
          if (skip.has(i)) continue
          if (!buildMod.cellDone(bot, home, plan[i])) {
            // A floor patch (1c4) spends a loose plank like a wall cell.
            if (plan[i].kind === 'planks' || plan[i].kind === 'fill') planks++
            else other++
          }
        }
      } catch (_) {
        return false
      }
      if (planks + other <= 0) return false
      // No livelock: a missing door/table item for the NEXT unfinished cell
      // means build cannot advance — yield so gather/craft (or a new site)
      // run. Only the next cell gates, never the whole remainder: the door
      // is crafted at the placed table after build lays it, so a door gate
      // on later cells deadlocks a fresh site (xoj). Skipped cells are
      // given up and do not gate.
      try {
        const next = buildMod.nextCellIdx(bot, home, ctx.buildSkip, ctx) // build's own pick (6x7.21)
        if (next < 0) return false
        const cell = buildMod.blueprintFor(home)[next]
        // 45j: an unloaded site (respawn far away) reads every cell as
        // undone, so the next cell is the long-placed table — the table
        // gate would drop build for good. Batch on planks only: the build
        // step walks to the site and re-scans there. A built house far
        // away is not unfinished work (revmux 01): no walk home to repair.
        if (!buildMod.cellLoaded(bot, home, cell)) return !home.built && facts.planks >= Math.min(PLANK_COUNT, 16)
        // A loaded house can source the next cell's materials during
        // daytime, even before the old gathered-planks batch is full.
        if (facts.time === 'day' && buildMod.canSourceMaterials(bot)) return true
        const kind = cell.kind
        if (kind === 'table' && !(facts.table > 0)) return false
        if (kind === 'door' && !(facts.door > 0)) return false
      } catch (_) {
        return false
      }
      if (planks > 0) return facts.planks >= Math.min(planks, 16)
      return true
    },
    chat: () => 'on my own: building the house',
    verb: 'building the house',
  },
  beds: {
    // The two bedroom beds (jr2.2): wool hunt, craft at the table, place in
    // the bedrooms — the bot's first (sleep sets the home respawn). Day only:
    // the hunt owns the body and must not run past dark (bring dusk-cancels
    // self orders, but the step never opens one at night in the first place).
    // Non-v2 homes read beds='both' (nothing owed), so no version check here.
    // 9kd/9qt0: two sheepless hunts latch beds off in real time — until a
    // woolly sheep is sighted 30+ min after the last failure, or 2 h pass
    // (beds.sheepLatched; death-respawns release the stepFail hold, so it
    // cannot hold this).
    feasible: (facts, bot, ctx) => {
      // Castle first (vmzq.19): an active castle vetoes the wool hunt —
      // its place/bank legs walk home, 500 blocks in run3 — and an L2
      // park keeps the veto past the task radius (R2 minor 3).
      if ((castleFirst(ctx, 'beds') && !castleBedOwed(bot, ctx)) || castleParkLeash(ctx)) return false
      if (!(facts.time === 'day' && facts.home === 'built' && (facts.beds === 'none' || facts.beds === 'one'))) return false
      // vmzq.61: an unreachable/unplaceable bed holds on home/bed-count/time, not the facts text.
      try { const m = require('./behaviours/beds'); return !m.placeHeld(ctx, bot) && !m.sheepLatched(ctx, bot) } catch (_) { return true }
    },
    chat: () => 'on my own: making the beds',
    verb: 'making beds',
  },
  sitebed: {
    // The castle spawn bed (vmzq.33 minimal): when the bot HAS a bed (pack,
    // or the adopted home chest already within reach — no walks, hunts, or
    // crafts), place it outside the footprint and off the door path and
    // click it to set the spawn (prod run 8: 83 min lost to world-spawn
    // walkbacks). Ranks below the castle chain: laying never waits for it.
    // Without a bed it is infeasible by construction (master-identical).
    feasible: (facts, bot, ctx) => {
      if (!castleFirst(ctx)) return false
      if (facts.time !== 'day' && facts.time !== 'dusk') return false
      try {
        const m = require('./behaviours/sitebed')
        if (m.siteBedStands(bot, ctx)) return false
        const cb = ctx && ctx.sitebed
        const n = bot && bot.time && typeof bot.time.day === 'number' ? bot.time.day : -1
        if (cb && cb.deadDay === n) return false
        return m.bedReady(bot, ctx)
      } catch (_) { return false }
    },
    chat: () => 'on my own: placing the site bed',
    verb: 'placing the site bed',
  },
  light: {
    // Day shift only: walking the yard at night is the danger being fixed.
    // Fuel floor mirrors the behaviour's reserve (deferred require: the
    // equip precedent — goal.js loads inside the behaviour chain).
    feasible: (facts, bot, ctx) => {
      if (facts.time !== 'day') return false
      // Home-leg leash (vmzq.19 R2, major 2): no cross-map torch run.
      if (homeLegVetoed(bot, ctx, 'light')) return false
      const home = ctx && ctx.home
      if (!home || !home.site) return false
      // Built only (revmux 01 majors): on an unbuilt site light outranks
      // gather, spends house planks on sticks, and skips the roof spot
      // (no roof = no ref) for the whole session.
      if (facts.home !== 'built') return false
      if (!(facts.unlit > 0)) return false
      if ((facts.torches || 0) > 0) return true
      const lm = require('./behaviours/light')
      if (lm.spendableFuel((facts.coal || 0) - (facts.charcoal || 0), facts.charcoal) <= 0) {
        // 33vm charcoal path: a log cooking, or wood plus a standing home
        // furnace (light.js torchOp mirror) — never coal below the reserve.
        if (ctx && typeof ctx.lightSmeltAt === 'number') return true
        if (!lm.charcoalWood(facts.logs || 0, facts.planks || 0, facts.maxPlanks || 0, facts.sticks || 0)) return false
        try { return !!require('./behaviours/furnace').furnaceReady(bot, ctx) } catch (_) { return false }
      }
      // maxPlanks, not planks: stick recipes cannot mix woods (01 minor).
      return (facts.sticks || 0) > 0 || (facts.maxPlanks || 0) >= 2 || (facts.logs || 0) >= 1
    },
    chat: () => 'on my own: lighting the yard',
    verb: 'lighting torches',
  },
  castlefetch: {
    // Castle material (g0z.4): fetch the next castle batch — castle chest,
    // craft, then dig/chop (behaviours/castlefetch.js). Day only, after the
    // house chain, before the castle step itself: a running fetch keeps
    // going to its stack target (no shuttle per 16 cells); a fresh one
    // starts only while the castle has nothing to lay now. Nothing
    // reachable fails it and failHolds parks it (bounded, see
    // CASTLEFETCH_RETRY_MS) — never feasible-but-no-progress.
    feasible: (facts, bot, ctx) => castleFetchGo(facts, bot, ctx),
    chat: () => 'on my own: fetching castle material',
    verb: 'fetching castle material',
  },
  castle: {
    // The castle project (g0z.3): a day job after the house chain. Feasible
    // only when it progresses NOW: a keep-clear dig next, or the next
    // cell's material on hand as a batch (castle.js menuFact). A running
    // leg keeps going on a partial batch ('some') — the word flips at the
    // batch line mid-leg, and dropping there would strand the remainder.
    // stay/gohome/equip outrank it, so the bot still sleeps and rearms.
    // A running fetch owns the body to its stack target (revmux 01): the
    // model menu must not cut it at the batch line either.
    // h0lo.25: a bounded prep wait does not re-pick the same held prep during its release.
    feasible: (facts, bot, ctx) => castleGo(facts, ctx, bot) && !(ctx?.castle?.phase === 'prep' && prepWaitReleased(ctx)) &&
      !(ctx && ctx.step === 'castlefetch' && ctx.stepStatus === 'running' && castleFetchGo(facts, bot, ctx)),
    chat: () => 'on my own: building the castle',
    verb: 'building the castle',
  },
  bank: {
    // Castle bank (idkcraft-qxql.12): deposit the castle kinds carried
    // above the kit keep into the castle chest — the step the chooser
    // picks to stock the castle (castlefetch fetches, equip/gather source;
    // this step only moves items). Pinned only: the FSM never takes it on
    // its own (no hard-coded feeding loop — revmux 01-review body-1: an
    // unpinned bank outranked equip/gather and re-failed a full chest on
    // every text change). Day only, castle order active, the footprint
    // chest known, and a real surplus on hand.
    feasible: (facts, bot, ctx) => {
      if (!facts || facts.pinned !== 'bank') return false
      if (facts.time !== 'day') return false
      if (lowHpGated(bot, facts, ctx)) return false
      if (!ctx || !ctx.castle || !ctx.castle.site || facts.castle === 'none' || facts.castle === 'parked') return false
      try {
        if (!require('./behaviours/castlefetch').castleChest(bot, ctx && ctx.castle)) return false
      } catch (_) { return false }
      try {
        return require('./behaviours/bank').surplus(bot, ctx).length > 0
      } catch (_) { return false }
    },
    chat: () => 'on my own: banking castle material in the castle chest',
    verb: 'banking castle material',
  },
  gather: {
    // Only while material is still missing: plank-equivalent on hand vs the
    // house budget (table 4 + door 6 + NEED_PLANKS planks), and never once
    // the house is built — otherwise the bot farms forever and rest is
    // unreachable after the job is done. A started load is always finished
    // (logs < NEED_LOGS): stopping mid-load strands sub-batch logs that the
    // batch craft gate can never take — rest forever with work remaining.
    // atl.4: a still-holding gather failure is not feasible — the behaviour
    // replays the same final while the log count stands (decide's stepFail
    // is the menu-wide twin of this gate). gyw: relocation past the
    // failure point releases — new ground may hold nearer trees.
    // Owner 2026-11-10 (idkcraft-woodstarve): no bans on chopping — the
    // house park, castle-first, fetch hold and chest cover vetoes are gone
    // (gather banks chest logs first itself). What stays: night+hurt, the
    // failed hold (anti-spin) and the stock cap (house budget, or
    // NEED_LOGS logs' worth once built).
    feasible: (facts, bot, ctx) => {
      if (nightHurt(facts)) return false
      // Kept (anti-spin, atl.4/gyw): a failed gather holds while the log
      // count and the spot stand; relocation or a new log releases it.
      try {
        if (gatherFailedHolds(ctx && ctx.gather, facts.logs, bot)) return false
      } catch (_) { /* fall through to facts */ }
      // h0lo.52: a woodless farmbuild is infeasible; chop (or bank chest logs) first.
      try { if (require('./behaviours/farmbuild').woodShort(facts, bot, ctx)) return true } catch (_) { /* facts below */ }
      // h0lo.18 stock-ahead window: one capped load of logs near the site.
      if (require('./goal-unlock').goalUnlock(ctx, 'stock')) return (facts.logs || 0) < NEED_LOGS
      // Explicit material needs still draw shared wood before chopping.
      // Post-build bed top-up (jr2.2) and the castle kit chop (qxql.2) keep
      // their own bounds.
      if (facts.home === 'built' && (facts.beds === 'none' || facts.beds === 'one') && (facts.maxPlanks || 0) < 6 && (facts.logs || 0) < NEED_LOGS) return true
      if (castleChopKind(facts)) return true
      // A full load waits for craft (a parked house never crafts it): no
      // instant-done re-picks that chat 'got 14 logs' all park long.
      if ((facts.logs || 0) >= NEED_LOGS) return false
      const total = facts.planks + facts.logs * 4
      // Built home: a modest stock (NEED_LOGS logs' worth) caps the chop,
      // including shared deposits even without an adopted home chest, or
      // stockpile would re-arm gather to withdraw its own deposit (h0lo.101).
      if (facts.home === 'built') {
        const stock = require('./cheststock')
        const banked = process.env.BOT_BODY === 'baritone' ? stock.sharedChestWood(ctx) : stock.homeChestWood(ctx)
        return total + banked < NEED_LOGS * 4
      }
      const need = needPlanks(ctx && ctx.home) + (facts.table > 0 ? 0 : 4) + (facts.door > 0 ? 0 : 6)
      // 8cx: the started load finishes only while loose planks alone are
      // short — with the budget covered a sub-batch remainder is no reason
      // to chop (prod: 136 -> 276 planks over 7 laps on 7 leftover logs).
      return total < need || (facts.logs > 0 && facts.logs < NEED_LOGS && facts.planks < need)
    },
    chat: () => 'on my own: gathering logs',
    verb: 'chopping wood',
  },
  deliver: {
    // Unload first: a waiting haul goes to the nearest online player
    // before the next forage leg. Nobody online (dxl) -> infeasible.
    // The owner wants the castle (g0z.3): a workable castle leg goes first,
    // for the model's menu too (the FSM already ranks castle above).
    feasible: (facts, bot, ctx) => facts.haul === 'waiting' && facts.player !== 'none' && !castleGo(facts, ctx, bot),
    chat: () => 'on my own: delivering the haul',
    verb: 'delivering',
  },
  stockpile: {
    // Bank the surplus in the home chest while the owner is away (atl.14):
    // adopt or place the chest first, then deposit. The haul gate is the
    // exact complement of deliver's: a waiting haul with a player online
    // belongs to deliver, with nobody online it belongs here (revmux
    // 01-review — gating on haul alone never banks the night's loot).
    // The chest=no branch runs only when actionable (a standing chest to
    // adopt, or the pack to place one): an unready bot must not preempt a
    // forage leg just to fail at once (revmux 02-review).
    // Site banking (vmzq.39): an active far castle banks at the site
    // instead — same surplus, the site chest, no home needed.
    feasible: (facts, bot, ctx) => {
      // h0lo.50: nothing to bank (no batch surplus, no handover, room in the
      // pack) is a no-op pick — done on its first tick, failed:idle loop.
      if (facts.surplus !== 'yes' && facts.gearHandover !== 'waiting' && facts.haul !== 'waiting' &&
        facts.chestTodo !== 'shed' && !packFull(bot, ctx)) return false
      // Site first; when the site cannot take it the home walk below is
      // still the unblock (vmzq.19 R3: a full pack pierces the leash).
      try {
        if (stockpileSiteBranch(facts, bot, ctx)) return true
      } catch (_) { /* undecidable: home below */ }
      return facts.home === 'built' && !facts.chestParked &&
        !(facts.haul === 'waiting' && facts.player !== 'none') &&
        // Home-leg leash (vmzq.19 R2, major 2): no cross-map banking run —
        // unless the pack is full (R3, round-2 major A): stockpile is the
        // only drain, and castlefetch/equip/gather yield pack-full counting
        // on it, so a leashed full pack stalls to the L2 park. The pierce
        // latches for the trip (R4, round-3 major): one placed block must
        // not turn the walk around, and dusk must not strand it.
        (!homeLegVetoed(bot, ctx, 'stockpile') || packFull(bot, ctx) || !!(ctx && ctx.stockpilePierced)) &&
        (facts.chest === 'no' ? facts.chestTodo !== 'none' : (facts.surplus === 'yes' || facts.gearHandover === 'waiting'))
    },
    chat: () => 'on my own: stockpiling at the home chest',
    verb: 'stockpiling',
  },
  gear: {
    // The blacksmith (ipn.3): forge the ladder (iron, then diamond) and hand
    // finished goods over. Built-home only: the table, furnace, and chest
    // all live there, and rw4 owns the body until built anyway. The plan is
    // the behaviour's (menuPlan, deferred require like light): ready works
    // now, want/wait announce once through the said latch, done never fires.
    feasible: (facts, bot, ctx) => {
      if (facts.home !== 'built') return false
      // Home-leg leash (vmzq.19 R2, major 2): the ladder waits for the castle.
      if (homeLegVetoed(bot, ctx, 'gear')) return false
      let plan = null
      try {
        plan = require('./behaviours/gear').menuPlan(facts, ctx)
      } catch (_) {
        return false
      }
      if (!plan || plan.state === 'done' || plan.state === 'hand') return false
      if (plan.state === 'ready') return true
      let said = null
      try {
        said = ctx && ctx.gear && ctx.gear.saidNeed
      } catch (_) { /* unlatched */ }
      return plan.key !== said
    },
    chat: () => 'on my own: forging better gear',
    verb: 'forging gear',
  },
  forage: {
    // Known valuable find nearby (planForage: value rank, pickaxe gate).
    // Nothing known -> explore finds more. A failed leg holds FORAGE_RETRY_MS
    // past any known flip (bt8s, the castlefetch demand precedent): the
    // text-keyed failHolds releases on every near/none flip and churned
    // forage<->explore every few seconds on the rig. A blocked castle vetoes
    // the hunt by day (g0z.23): the bot stays on the build instead. A
    // parked task keeps the hunt but only near finds (vmzq.3 side work):
    // the pickers in forage.js skip far cells while parked, so known
    // reads none when only far finds remain — no gate needed here.
    feasible: (facts, bot, ctx) => facts.known === 'near' && !nightHurt(facts) && !castleGo(facts, ctx, bot) && !forageHeld(ctx) && !castleBlocked(facts),
    chat: () => 'on my own: foraging resources',
    verb: 'foraging',
  },
  tidy: {
    // h0lo.64: dig back own temporary blocks (src/litter.js ledger) the bot
    // walked away from, or any older than 10 min, within 64 blocks. Day only.
    feasible: (facts, bot, ctx) => {
      if (Date.now() < ctx?.tidyRetryAt) return false
      try { return require('./behaviours/tidy').tidyFeasible(facts, bot, ctx) } catch (_) { return false }
    },
    chat: () => 'on my own: digging back my scaffold blocks',
    verb: 'tidying scaffold',
  },
  heal: {
    // mhv0.2: refill own dig pits and blast craters (src/scars.js ledger), v2 body, day.
    feasible: (facts, bot, ctx) => {
      try { return require('./behaviours/heal').healFeasible(facts, bot, ctx) } catch (_) { return false }
    },
    chat: () => 'on my own: filling holes near the castle',
    verb: 'filling holes',
  },
  reforest: {
    // Idle sapling farming (idkcraft-6p4l): beat nearby leaves and bank
    // the saplings. Day only, never under an active castle order (it
    // would steal body time from the castle — qxql.2), pack room for the
    // pickups, and leaves in reach (the behaviour's own registry scan).
    feasible: (facts, bot, ctx) => {
      try {
        return require('./behaviours/reforest').reforestFeasible(facts, bot, ctx)
      } catch (_) {
        return false
      }
    },
    chat: () => 'on my own: beating leaves for saplings',
    verb: 'beating leaves',
  },
  farmbuild: {
    // The farm structure (idkcraft-qphv.1): barn, pen, field through the
    // house builder. Explicit 'build farm' orders and daytime upkeep only.
    feasible: (facts, bot, ctx) => {
      if (nightHurt(facts)) return false
      try {
        const fbm = require('./behaviours/farmbuild')
        // h0lo.52: woodless -> gather first; a held gather leaves acquireCellMaterial's chest fallback.
        if (fbm.woodShort(facts, bot, ctx) && !gatherFailedHolds(ctx && ctx.gather, facts.logs, bot)) return false
        return fbm.feasible(facts, bot, ctx)
      } catch (_) { return false }
    },
    chat: () => 'on my own: building the farm',
    verb: 'building the farm',
  },
  farm: {
    // Wheat autonomy (idkcraft-1z1m): till soil, water, plant seeds and
    // harvest wheat, carrying the crop to sheep. Day only, never under an
    // active castle order (the reforest gate), pack room for the harvest,
    // and a leg actionable now (the behaviour's own scan).
    feasible: (facts, bot, ctx) => {
      try {
        return require('./behaviours/farm').farmFeasible(facts, bot, ctx)
      } catch (_) {
        return false
      }
    },
    chat: () => 'on my own: tending the wheat field',
    verb: 'tending wheat',
  },
  explore: {
    // Blind search once the house stands; pre-house gaps rest (rw4 owns the
    // body until built) — except the stranded hard state (gyw): a
    // failed-holding gather on an alone day opens the home-anchored bounded
    // spiral, so the menu moves the bot to new ground instead of idling
    // where gather died. Night pre-house never wanders, and neither does a
    // bot with anyone online (p4s: stay with the player, the owner sees) —
    // except for a build order (vmzq.65): with an unbuilt house site the
    // stranded walk-out runs with people online, owner-approved.
    // A blocked castle vetoes the built-home search by day (g0z.23); the
    // pre-house stranded branch below stays. A parked task vetoes the
    // built-home search (vmzq.3: the parked wander is the failure to
    // stop); the stranded branch vetoes on the house park only (R2).
    feasible: (facts, bot, ctx) => {
      // h0lo.9 tier-3 scout window: a capped day ring walk round the site.
      if (require('./goal-unlock').goalUnlock(ctx, 'scout')) return facts.time === 'day' && require('./holds').farStartOk(bot)
      // A prep no-target hold can report castle=clear to the ordinary JEV menu.
      if (ctx?.castle?.fleetProject && ctx.castle.phase === 'prep' && !ctx.castle.parked &&
          !ctx.llmOrder && ctx.taskPlanStep !== 'explore' && facts.pinned !== 'explore') return false
      // A new bearing can still cross the same flooded perimeter after respawn.
      if (facts.home === 'built' && ctx?.waterExploreUntil > Date.now() && ctx.taskPlanStep !== 'explore') return false
      // Wood-starved and gather already failed here: explore past a park.
      if (facts.home === 'built') return !castleBlocked(facts) && (!taskParked(ctx) || (facts.time === 'day' && woodStarved(facts, ctx) && gatherOut(ctx, facts, bot)))
      if (facts.time !== 'day') return false
      if (facts.player !== 'none' && !houseSiteActive(ctx)) return false
      // The stranded branch is the only release for a no-trees hold (gyw),
      // so an owner castle stop — no timer, never auto-resumes — must not
      // veto it (R2). Only the timer-bounded house park does — unless the
      // bot is wood-starved (no logs, planks short; a table alone makes no pickaxe).
      try {
        return gatherFailedHolds(ctx && ctx.gather, facts.logs, bot)
      } catch (_) {
        return false
      }
    },
    chat: () => 'on my own: exploring outward',
    verb: 'exploring',
  },
  rest: {
    // h0lo.49: by day, healthy, a rest whose anchor just failed is no option: other work wins the menu.
    feasible: (facts, bot, ctx) => !(ctx?.restAnchorFail && Date.now() < ctx.restAnchorFail.until &&
      facts?.time === 'day' && facts.health === 'ok' && facts.food === 'ok'),
    chat: (facts) => (facts.home === 'none' ? 'on my own: resting near spawn' : 'on my own: resting at the home site'),
    verb: 'resting',
  },
}

// Only built-in step ids become diagnostic labels. Loaded skills can add
// menu entries later without putting their ids into the timing log.
for (const [name, entry] of Object.entries(MENU)) {
  const feasible = entry.feasible
  const label = `feasible.${name}`
  entry.feasible = function (...args) {
    const end = metrics.startDecisionCall(args[1], label)
    try { return feasible.apply(this, args) } finally { end?.() }
  }
}

// Castle leg can progress now (g0z.3): day only, an unparked castle whose
// next cell is a keep-clear dig or has its material batch on hand; a
// running castle leg finishes a partial batch. Shared by MENU.castle and
// the deliver/forage yield.
function castleGo(facts, ctx, bot = null) {
  const w = facts && facts.castle
  if (typeof w !== 'string' || facts.time !== 'day') return false
  if (!registered('castle')) return false
  if (lowHpGated(bot, facts, ctx)) return false // vmzq.49: eat first, then climb (.51: bounded)
  if (w === 'clear' || w === 'finish' || w === 'tidy' || w.endsWith('-batch')) return true // g0z.62: 'tidy' = walk back to the complete castle
  if (!w.endsWith('-some')) return false
  if (ctx && ctx.step === 'castle' && ctx.stepStatus === 'running') return true
  // Partial batch (prod 2026-11-15 bot3: frame-some with logs on hand, the
  // fetch held for an hour): a held or loop-blocked fetch lays what the pack has.
  const kind = w.slice(0, w.lastIndexOf('-'))
  if (stockpileMod.acquireCapacity(ctx, kind)) return true
  if (loopBlocked(ctx, kind)) return true
  try { return !!bot && require('./behaviours/castlefetch').holdFor(bot, ctx, kind) } catch (_) { return false }
}

// No-progress loop breaker (prod 2026-11-15 bot3: a task-plan pinned
// gather<->castlefetch 56x each in an hour, castle +15). Pins alternating
// within two steps LOOP_SWITCHES times with the castle metric flat drop the
// plan/commit and block the castle's waiting kind for LOOP_BLOCK_MS: its
// fetch goes off (castlefetch.demand) and a partial on hand lays (castleGo).
const LOOP_SWITCHES = 4
const LOOP_BLOCK_MS = 30 * 60 * 1000
function loopBlocked(ctx, kind) {
  const b = ctx && ctx.loopBlocked
  return !!(b && kind && b[kind] && Date.now() < b[kind])
}
// true when this pin closes a loop (the kind is then blocked)
// Need log on each resource pick (owner 2026-11-18): what the step serves
// and how far the stock (pack + all known chests) is from its target.
const PICK_ITEM = { gather: 'oak_log', reforest: 'oak_log', farm: 'wheat' }
function logWorkPick(bot, ctx, step) {
  try {
    let item = PICK_ITEM[step]
    if (step === 'forage') { const t = forageMod.planForage(bot, ctx); item = t && t.drop }
    if (!item) return
    const n = require('./cheststock').needOf(bot, ctx, item)
    console.log(`work pick step=${step} item=${n ? n.item : item} have=${n ? n.have : '?'} want=${n ? n.want : '?'}`)
  } catch (_) { /* log best-effort */ }
}

function noteLoop(ctx, step) {
  if (!ctx) return false
  const p = ctx.castle && ctx.castle.progress
  const m = p && typeof p.done === 'number' ? p.done : null
  const seq = (ctx.loopSeq = (ctx.loopSeq || []).filter((e) => e.m === m)) // metric moved: start over
  if (seq.length === 0 || seq[seq.length - 1].step !== step) seq.push({ step, m })
  if (seq.length > LOOP_SWITCHES + 1) seq.shift()
  const steps = [...new Set(seq.map((e) => e.step))]
  if (seq.length <= LOOP_SWITCHES || steps.length > 2) return false
  ctx.loopSeq = []
  const kind = (ctx.castleWord && ctx.castleWord.kind) || 'none'
  ctx.loopBlocked = { ...(ctx.loopBlocked || {}), [kind]: Date.now() + LOOP_BLOCK_MS }
  try { console.log(`loop-break steps=${steps.join('<->')} kind=${kind}`) } catch (_) { /* log best-effort */ }
  return true
}

// Health gate (idkcraft-vmzq.49): at low health with nothing edible on
// hand the castle legs stand down — run8 worked the y72 frame at low hp
// (fell 13:29) and walked back into a day zombie (died 15:52), kit
// food=0 both times, because no gate exists. eatReflex cannot help
// (nothing to eat), so forage (a hunt) or rest runs until food or regen
// lands. With food on hand the reflex eats and work continues. An
// unreadable pack reads fed (fail open: the old behaviour).
// Bounded stand-down (idkcraft-vmzq.51): the .49 gate above idles the
// castle until the watchdog parks when hp stays low with no food, no
// animals and no regen. Past LOW_HP_GATE_MS of continuous gating the work
// resumes at low hp — an idle bot starves anyway, and retreat/pillar still
// own live combat. The clock arms in decide() on the raw pack check; an
// unarmed ctx reads gated (fail closed, the .49 shape).
// Continuity gap (67z3 revmux 01 minor): decide runs on work ticks only
// (~1 s), so a longer silence means fight, follow or pause owned the body
// and the 'continuous' in continuous gating is unverified.

// Return-to-site radius (idkcraft-vmzq.50): past 64 XZ from the castle
// centre the day belongs to the walk back, not to far legs. 64 is the
// epic's own bound (PARK_FORAGE_RADIUS) and the task radius.
const GOSITE_DIST = 64
function displacedFromCastle(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st || !st.site || typeof st.site.x !== 'number') return false
    // Active castle only (unfinished, unparked) — or a complete one whose
    // tidy visit is due (g0z.62: castle.js tidyDue, the 'tidy' word).
    if (!castleFirst(ctx) && !tidyDue(st)) return false
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    const c = castleSiteCentre(st)
    return Math.hypot(bp.x - c.x, bp.z - c.z) > GOSITE_DIST
  } catch (_) {
    return false
  }
}
// Climb-first test (vmzq.50): the behaviour's own headroom probe — one
// source, so the menu and the leg can never disagree on what is deep.
function needsClimb(bot) {
  try {
    return !!require('./behaviours/gocastle').climbNeeded(bot)
  } catch (_) {
    return false
  }
}
// The far castle wall can be 32 blocks from the home corner. A pair
// of endermen in a covered cave below it must not restart the same walk.
function coveredCastleThreat(bot, ctx, e, distance) {
  // A distant skeleton or drowned beneath the yard can accompany the cave
  // endermen. Keep the whole close band and all visible threats.
  const below = (e.name === 'skeleton' || e.name === 'drowned') && distance > 10 && bot.entity.position.y - e.position.y >= 4
  if (ctx.stepStatus !== 'running' || !ctx.castle?.site) return false
  // Glazing supply walks cross caves. Keep the retreat for any exposed
  // or close mob, including when only part of a group is under cover.
  if (ctx.step === 'castlefetch' && ctx.stepPick?.why === 'castle-glazing' &&
      ctx.castleFetch?.kind === 'pane' && bot.health >= 16) {
    return coveredOnRoute(bot, ctx, e, distance)
  }
  // Distant helpers still see the body phase until they reach the loaded
  // tower. A mixed group under the road used to reset every departure.
  if ((ctx.step === 'castle' || ctx.step === 'gocastle') && ctx.castle.phase === 'body' &&
      ctx.castle.fleetProject && bot.health >= 16 && require('./castle').isLighthouse(ctx.castle.blueprintVersion)) {
    return coveredOnRoute(bot, ctx, e, distance)
  }
  const walk = ctx.step === 'castle' && ctx.castleGoal && bot.pathfinder?.goal === ctx.castleGoal
  // A stone refill walks past the same cave. Only the active near
  // chest approach gets this allowance, never mining or travel.
  const chest = ctx.step === 'castlefetch' && ctx.castleFetch?.kind === 'stone' &&
    ctx.castleFetchGoal && bot.pathfinder?.goal === ctx.castleFetchGoal &&
    ctx.lastGoalKey?.startsWith('castlefetch-chest:') && ctx.lastGoalKey === ctx.castleFetch.chestKey
  if (!(walk || chest) || (e.name !== 'enderman' && !(walk && below))) return false
  try {
    const castle = require('./castle')
    // A tower walk starts in the shelved residence. Its cave is still
    // under the yard even though the active blueprint is elsewhere.
    const shelf = ctx.castleShelf
    const leaving = walk && shelf?.phase === 'complete' && shelf.site && !shelf.parked &&
      castle.isLighthouse(ctx.castle.blueprintVersion) && castle.onSite(shelf, bot.entity.position, 0)
    if (e.name === 'drowned' && !leaving) return false
    return (leaving || castle.onSite(ctx.castle, bot.entity.position)) && coveredDayThreat(bot, ctx, e, distance)
  } catch (_) { return false }
}

// Threatened (vmzq.49 R1): a hostile within the retreat release band.
// The gocastle threat gate keys off it: a low, foodless walk through
// mobs is the run8 death, while quiet travel stays legal.
function threatNear(bot, range = 10, count = 1, farmCtx = null) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return false
    const entities = (bot && bot.entities && typeof bot.entities === 'object') ? Object.values(bot.entities) : null
    if (!Array.isArray(entities)) return false
    let allHidden = !!farmCtx
    for (const e of entities) {
      if (!e || e.type === 'player' || !e.position) continue
      if (!HOSTILE_NAMES.has(e.name || '')) continue
      if (e.isValid === false) continue
      let d = null
      try { d = bp.distanceTo(e.position) } catch (_) { continue }
      if (!(typeof d === 'number' && d <= range)) continue
      if (coveredWorkThreat(bot, farmCtx, e, d)) continue
      // Keep the original threshold for mixed groups, even if a visible
      // attacker comes after several underground mobs in entity order.
      if (allHidden && !hiddenFarmThreat(bot, farmCtx, e, d) && !coveredCastleThreat(bot, farmCtx, e, d)) allHidden = false
      if (--count <= 0 && !allHidden) return true
    }
    return false
  } catch (_) {
    return false
  }
}
// Dusk dig-up (vmzq.50): underground and displaced at dusk, the climb
// runs before shelter. Night keeps shelter (vmzq.48 owns it). R1: the
// carve-out means "the climb leg WILL run" — a held (failed) or
// threat-gated climb falls back to shelter instead of wandering.
function duskClimbOut(facts, bot, ctx) {
  try {
    if (!facts || facts.time !== 'dusk') return false
    if (!castleFirst(ctx) || !displacedFromCastle(bot, ctx) || !needsClimb(bot)) return false // tidy is day only
    if (lowHpGated(bot, facts, ctx, true) && threatNear(bot)) return false
    return !failHolds(ctx, 'gocastle', goalText(facts, ctx && ctx.home), bot)
  } catch (_) {
    return false
  }
}
function tidyDue(st) {
  try { return require('./behaviours/castle').tidyDue(st) } catch (_) { return false }
}
function gocastleGo(facts, bot, ctx) {
  try {
    if (houseOrderPending(ctx) || !displacedFromCastle(bot, ctx)) return false
    if (!registered('gocastle')) return false
    // Owed repair first (fqkn): a complete castle's latched repair (castle.js)
    // is funded where the bot is — while that fetch can run, the tidy walk
    // (and siteFarFor's force, which reads this) waits; stock in hand or a
    // failed fetch (the latch drops) lets the walk back go.
    if (!castleFirst(ctx) && ctx.castleWord && ctx.castleWord.repair && castleFetchGo(facts, bot, ctx)) return false
    // Threat gate (vmzq.49 R1): low and foodless INTO mobs does not
    // travel — flee/recover first. Quiet travel stays legal (a fresh
    // respawn is full-hp anyway; the gate only bites a walk that has
    // already gone bad).
    if (lowHpGated(bot, facts, ctx, true) && threatNear(bot)) return false
    // A live supply trip owns its daytime walk out and back to the quarry entrance.
    if (facts && facts.time === 'day' && ctx.step === 'castlefetch' && ctx.stepStatus === 'running' &&
        ((facts.castle === 'fence-none' && ctx.castleWord?.continuingCraft) || ctx.castleFetch?.acquire || require('./castle-quarry').active(bot, ctx))) return false
    const t = facts && facts.time
    if (t === 'day') return true
    return t === 'dusk' && castleFirst(ctx) && needsClimb(bot) // the tidy trip is day only
  } catch (_) {
    return false
  }
}

// The leg would dig (stone, or stairs short on cobble: g0z.47) with no
// pickaxe — digTick ends 'done' at once, so castlefetch is re-picked every tick.
function needsDigNoPick(kind, facts, bot) {
  if ((facts.pickaxe || 0) > 0) return false
  if (kind === 'stone') return true
  try { return kind === 'stairs' && require('./behaviours/castlefetch').stairsCobbleShort(bot) } catch (_) { return false }
}
// Castle fetch can progress now (g0z.4): day, a material word (or blocked
// with its gated kind, g0z.23), the batch still short (castlefetch.demand
// — the behaviour's own done test), and the castle unable to lay now
// unless this fetch is the running leg.
// Stone needs a pickaxe: without one equip rearms first (it only replaces
// an absent pick), so a pick broken mid-batch hands over and comes back.
// ponytail: a castle chest full of cobble still waits for the pickaxe;
// add a chest probe here if a pickless owner-fed castle ever matters.
function castleFetchGo(facts, bot, ctx) {
  return castleFetchWhy(facts, bot, ctx) === null
}

// castleFetchGo's reason: null = go, else the gate that fired. A live
// acquire unlock for the word's kind (the chosen acquire-<item> option) is
// gated only by safety and by the kind being short (acquireWhy): "castle
// can lay now" and the pickless dig gate belong to the chest/dig legs, not
// to acquire (its recipe tree crafts the pick).
function castleFetchWhy(facts, bot, ctx) {
  const w = facts && facts.castle
  if (typeof w !== 'string') return 'no castle word'
  if (facts.time !== 'day') return 'night'
  if (lowHpGated(bot, facts, ctx)) return 'low health' // vmzq.49: eat first, then climb (.51: bounded)
  // Keep the verified return leg until its own entrance handoff. Night and health still preempt.
  if (require('./castle-quarry').active(bot, ctx)) return null
  // Blocked (g0z.23): the gated kind (menuFact keeps it on castleWord)
  // still wants its batch while the build stands.
  let kind = null
  if (w === 'blocked') {
    kind = ctx && ctx.castleWord && ctx.castleWord.kind
    try { if (!kind || !(kind in require('./behaviours/castlefetch').FETCH)) return 'blocked kind not fetchable' } catch (_) { return 'castlefetch unloadable' }
  } else {
    if (!/-(none|some|batch)$/.test(w)) return `castle word ${w}`
    kind = w.slice(0, w.lastIndexOf('-'))
  }
  if (!registered('castlefetch') || !registered('castle')) return 'castlefetch off'
  let acq = null
  try { acq = require('./goal-unlock').goalUnlock(ctx, 'acquire') } catch (_) { /* no window */ }
  if (acq === kind) return acquireWhy(facts, bot, ctx, kind)
  // V2 can supply the missing material while the build itself stays held.
  const failure = ctx?.stepFail?.castle
  const held = failure && failHolds(ctx, 'castle', goalText(facts, ctx.home), bot)
  if (held && (process.env.BOT_BODY !== 'baritone' || failReason(failure.status) !== `no-${kind}`)) return 'castle idle'
  // V2 prepares its tool as a resumable prerequisite inside the fetch leg.
  if (needsDigNoPick(kind, facts, bot) && process.env.BOT_BODY !== 'baritone') return 'no pickaxe'
  if (castleGo(facts, ctx, bot) && !(ctx && ctx.step === 'castlefetch' && ctx.stepStatus === 'running')) return 'castle can lay now'
  // h0lo.85 (prod: stockpile<->castlefetch loop touring empty chests for a complete castle's repair):
  // a complete castle's repair fetch needs a known target (castlefetch.repairTarget).
  // h0lo.87: mark it dry so the castle word moves on to the next ready kind (no leg runs to mark it).
  if (ctx && ctx.castle && ctx.castle.phase === 'complete' && !require('./behaviours/castlefetch').repairTarget(bot, ctx, kind)) {
    // bounded (codex P2): the h0lo.35 deadline clears it, so a source that appears later is re-read
    require('./behaviours/castle').noteDry(ctx, kind, 5 * 60 * 1000)
    return 'complete castle, no fetch target' }
  try {
    const fetch = require('./behaviours/castlefetch')
    const d = fetch.demand(bot, ctx)
    if (held && d?.kind !== kind) return 'castle idle'
    if (!(d?.short > 0)) return 'batch on hand'
    // Respect a failed tree search for wood crafts. A chest, a funded
    // recipe or a separate acquisition route still makes the fetch useful.
    if (held && !d.hop && !d.acquire && ['door', 'fence', 'gate', 'chest', 'torch'].includes(kind) &&
        facts.logs === 0 && facts.known === 'none' && ctx.gather?.final === 'failed:no-trees' && gatherOut(ctx, facts, bot)) {
      if (fetch.pickChest(bot, ctx, {}, kind)) return null
      const names = fetch.craftNames(bot, kind)
      if (!require('./behaviours/craftany').planCraft(bot, ctx, names, 1).ok) return 'castle idle'
    }
    return null
  } catch (_) {
    return 'demand unreadable'
  }
}

// The acquire-<item> gate (any castle kind): real safety only (night, low
// health) and the kind actually short: the pack stock (any variant) below
// what the next unlaid cells need plus the reserve (castlefetch.shortOf).
function acquireWhy(facts, bot, ctx, kind) {
  if (!facts || facts.time !== 'day') return 'night'
  if (lowHpGated(bot, facts, ctx)) return 'low health'
  const capacity = stockpileMod.acquireCapacity(ctx, kind)
  if (capacity && !stockpileMod.acquireCanResume(bot, ctx, capacity)) return 'waiting for inventory recovery'
  let short = 0
  try { short = require('./behaviours/castlefetch').shortOf(bot, ctx, kind) } catch (_) { return 'demand unreadable' }
  return short > 0 ? null : 'enough on hand'
}

// Blocked castle veto (g0z.23): while the build stands the bot stays on it
// (castlefetch, equip, rest at the site) instead of wandering off to
// explore/forage. Day only: the night steps own the night. Narrow on
// purpose — a stone-none word with no pickaxe keeps explore/forage as the
// only wood-finding path (widen to every in-progress word later if asked).
// Wood-starved (idkcraft-woodstarve): no logs, planks short (a standing table
// without wood crafts nothing). No
// tree-memory check: a stale/far remembered log must not veto explore; gather
// ranks first and explore only runs once gather is out (held after failing).
// WOOD_KIT: table 4 + pickaxe 3 + sticks 2 planks — below it no kit is craftable.
const WOOD_KIT = 9
function woodStarved(facts) {
  return facts.logs === 0 && (facts.planks || 0) < WOOD_KIT
}

function gatherOut(ctx, facts, bot) {
  try { return gatherFailedHolds(ctx && ctx.gather, facts.logs, bot) } catch (_) { return false }
}

function castleBlocked(facts) {
  if (!facts || facts.castle !== 'blocked' || facts.time !== 'day') return false
  return registered('castle')
}

// Fleet prep may have a protected obstruction and no independent stone or access
// work this tick. The castle executor rechecks those offers at the site.
function fleetPrepWaiting(bot, ctx, missingStone = false, unloading = false) {
  const st = ctx?.castle
  if (!st?.fleetProject || (!missingStone && ctx.fleetPrepBlocked !== st) || st.phase !== 'prep' || st.parked || !st.site ||
      !require('./behaviours/packroom').ordinaryStorageWork(ctx) ||
      (ctx.home?.ownerRequestedBuild && !ctx.home.built) || ctx.capacityBank || ctx.toolPrepActive ||
      (ctx.step !== 'castle' && (ctx.buildCellsInFlight || ctx.placeInFlight || ctx.digInFlight)) ||
      (ctx.step === 'castlefetch' && ctx.stepStatus === 'running' && ctx.castleFetch)) return false
  const castle = require('./behaviours/castle')
  return timeWord(bot) === 'day' && castle.nearSite(bot, st) && (unloading || castle.siteLoaded(bot, st)) && !fleetSurfaceReturning(bot, ctx)
}

const fleetPrepResults = new WeakMap()
const stoneScoutWaits = new WeakMap()
const STONE_SCOUT_WAIT_MS = 20_000
// h0lo.25: one fleet prep wait episode is bounded; then the ordinary menu runs for
// a release window. Gaps under the stitch (travel resets) do not restart the clock.
const PREP_WAIT_MAX_MS = 60_000, PREP_RELEASE_MS = 300_000, PREP_WAIT_STITCH_MS = 30_000
function prepWaitReleased(ctx, now = Date.now()) {
  const b = ctx.fleetPrepBound
  return b?.project === ctx.castle && b.releaseUntil > now
}
// Called on each idle tick of the wait; arms the release once the episode passes the bound.
function prepWaitClock(ctx, now = Date.now()) {
  if (String(process.env.STALL_DECIDE || '') === '0') return // the old unbounded park path, as task.js stallDecideOn
  let b = ctx.fleetPrepBound
  if (!b || b.project !== ctx.castle || b.releaseUntil || now - b.lastAt > PREP_WAIT_STITCH_MS) b = ctx.fleetPrepBound = { project: ctx.castle, since: now }
  b.lastAt = now
  if (now - b.since < PREP_WAIT_MAX_MS) return
  b.releaseUntil = now + PREP_RELEASE_MS
  console.log(`fleet prep wait bounded secs=${Math.round((now - b.since) / 1000)} release=${PREP_RELEASE_MS / 1000}s`)
}
const QUARRY_OWED_MAX_MS = 45_000 // one 30 s resume retry, then retire the receipt

function fleetPrepResult(bot, ctx) {
  if (!fleetPrepWaiting(bot, ctx)) return null
  const last = observedFleetPrep(bot, ctx)
  return last ? last.result : { state: 'deferred', reason: 'prep-recheck-pending' }
}

function observedFleetPrep(bot, ctx) {
  const last = fleetPrepResults.get(ctx), p = bot.entity?.position
  if (last && p && ctx.castle?.phase === 'prep' && last.project === ctx.castle && last.gen === stepGen(ctx) &&
      last.dimension === bot.game?.dimension &&
      last.x === Math.floor(p.x) && last.y === Math.floor(p.y) && last.z === Math.floor(p.z)) return last
  return null
}

// Match the executor's stock calculation. Cached chest and terrain sightings
// can guide a search, while an admitted quarry still needs its live guards.
function castlePlanningEvidence(bot, ctx) {
  const project = ctx?.castle
  if (typeof bot?.inventory?.items !== 'function' || !project || project.parked || project.phase === 'complete') return null
  const castle = require('./behaviours/castle')
  const word = ctx.castleWord
  const need = project.phase !== 'prep' && word?.kind === 'stone' ? word.left : 0
  const supply = ctx.castleFetch?.prepSupply
  const admitted = !!supply && ctx.step === 'castlefetch' && ctx.stepStatus === 'running' &&
    ctx.castleFetch.prepSupplyGen === stepGen(ctx) && supply.offer?.project === project
  const observed = observedFleetPrep(bot, ctx)
  const evidence = {
    stone: { held: castle.held(bot, 'stone'), reserve: castle.reserveOf('stone'), usable: castle.usable(bot, 'stone', ctx, need) },
    supply: admitted && supply.offer.chest ? 'admitted stocked chest, rechecked before work' :
      admitted ? 'admitted quarry offer, rechecked before work' : 'no admitted quarry offer',
  }
  if (observed && Date.now() - observed.at <= 15000) {
    const { state, reason, measured } = observed.result
    evidence.localQuarry = { state, reason, measured: measured === true }
    evidence.localPlacement = { state: observed.placement, ...observed.blocker }
  }
  return evidence
}

function reportFleetPrep(bot, ctx, result, alts) {
  const last = fleetPrepResults.get(ctx), p = bot.entity.position
  const blocked = ctx.fleetPrepBlocked === ctx.castle
  const placement = blocked ? 'no-verified-work' : 'waiting-for-stone'
  const blocker = blocked ? ctx.castleWord?.prepBlocker : undefined
  fleetPrepResults.set(ctx, { project: ctx.castle, gen: stepGen(ctx), dimension: bot.game?.dimension, at: Date.now(),
    x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), result, placement, blocker })
  if (last?.project !== ctx.castle || last.result.state !== result.state || last.result.reason !== result.reason ||
      last.placement !== placement || last.blocker?.prep !== blocker?.prep || last.blocker?.placement !== blocker?.placement) {
    const detail = blocker ? ` prep=${blocker.prep} access=${blocker.placement}` : ''
    console.log(`fleet castle waiting at site state=${result.state} reason=${result.reason} placement=${placement} decision=local-recheck${detail}`)
  }
  reportPrepLedger(bot, ctx, result, blocker, alts)
}

const LEDGER_HEARTBEAT_MS = 60000
const prepLedgers = new WeakMap()
// One measured wait line (idkcraft-qxql.127.14): classes only, no coordinates.
// Reads only values the tick already computed and the inventory.
function reportPrepLedger(bot, ctx, result, blocker, alts) {
  const castle = require('./behaviours/castle')
  const prep = ctx.castlePrep, area = prep?.stoneWalkArea, p = bot.entity.position
  const feet = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const root = !area ? 'unknown' : !area.visited.size ? 'invalid:unwalkable-feet' : area.origin !== feet && !area.visited.has(feet) ? 'invalid:moved' : 'valid'
  const classes = `state=${result.state} reason=${result.reason} prep=${blocker?.prep || 'none'} gate=${blocker?.gate || 'none'}` +
    ` wall=${prep?.wallDenial || 'unread'} root=${root}`
  const now = Date.now(), last = prepLedgers.get(ctx)
  if (last?.project === ctx.castle && last.classes === classes && now - last.at < LEDGER_HEARTBEAT_MS) return
  prepLedgers.set(ctx, { project: ctx.castle, classes, at: now })
  // alts is a thunk: the full probe pass runs only when the line prints.
  console.log(`fleet prep ledger bot=${bot.username} ${classes} alts=${alts?.() || '-'} component=${area?.visited.size ?? 0}` +
    ` stone=${castle.held(bot, 'stone')}/${castle.reserveOf('stone')} planks=${castle.held(bot, 'planks')} pack=${bot.inventory.items().length}/36`)
}

function fleetSurfaceReturning(bot, ctx) {
  return timeWord(bot) === 'day' && require('./behaviours/gocastle').coveredFleetReturn(bot, ctx)
}

// Pickless castle (idkcraft-vmzq.37): facts.rearm (equip.pickRearmDue —
// no pickaxe, active castle, body underground, pack funds one) makes equip
// feasible without a station and goalFsm/chooseStep rank it ahead of the
// castle legs: prod's pick wore out in a forage tunnel at y~40 and the
// castle-rule walked the no-dig body there for 17 min while equip waited
// for a table.
// Swordless too (prod 2026-11-12: bot2 died 4x in 1 h at its castle with
// sword=0 and cobble+sticks+table in the pack — the castle-rule kept
// building; a failing equip drops out of names via its hold, so bounded).
function picklessCastle(facts, names) {
  return !!(facts && (facts.rearm || !((facts.sword || 0) > 0))) && names.includes('equip') &&
    (names.includes('castle') || names.includes('castlefetch') || names.includes('gocastle'))
}
// Site half of the stockpile feasible (vmzq.39, extracted R3): an active
// far castle banks at the site instead of home. Shared with the pierce
// latch below — a site pick is not a pierce, so it must not arm the latch
// (revmux 02-after-fix major 3).
function stockpileSiteBranch(facts, bot, ctx) {
  try {
    if (!stockpileMod.siteMode(bot, ctx)) return false
    if (facts.haul === 'waiting' && facts.player !== 'none') return false
    const adopted = !!(ctx && ctx.castle && ctx.castle.siteChest) || !!stockpileMod.castleBankAt(bot, ctx) // g0z.27 castle bank
    if (!adopted) {
      try { return stockpileMod.siteChestTodo(bot, ctx) !== 'none' } catch (_) { return false }
    }
    return facts.surplus === 'yes'
  } catch (_) {
    return false
  }
}
// Parked-castle leash (vmzq.19 R2, minor 3): an L2 castle park releases
// the vetoes so the bot does side work — but with the home past the task
// radius, beds/build side work marches 500 blocks home and back on
// resume, so they stay vetoed then. An owner park (no episode) releases
// fully: the owner stopped the castle, their call. Near-site side work
// proceeds under either park. Only the auto-resuming episode leashes (R3,
// round-2 major B): a latched 3rd park lasts till the owner speaks, and
// the day's fallback work is the house, not the stalled site.
// owner 2026-11-13: a castle bot with no bed in the pack and no site bed standing crafts one
// (the beds step lifts the castle veto for it; sitebed then lays it at the site).
function castleBedOwed(bot, ctx) {
  try {
    const bedMod = require('./behaviours/bed')
    return require('./behaviours/beds').bedItemsInPack(bedMod.packCounts(bot)) === 0 && !require('./behaviours/sitebed').siteBedStands(bot, ctx)
  } catch (_) { return false }
}
function castleParkLeash(ctx) {
  try {
    const st = ctx && ctx.castle
    if (houseOrderPending(ctx) || !st || !st.taskPark || st.taskPark.auto !== true || !st.site || typeof st.site.x !== 'number') return false
    const h = ctx && ctx.home && ctx.home.site
    if (!h || typeof h.x !== 'number') return false
    return Math.hypot(h.x - st.site.x, h.z - st.site.z) > require('./behaviours/explore').TASK_SEARCH_RADIUS
  } catch (_) {
    return false
  }
}

// House-chain veto (idkcraft-qxql.2): while an unfinished, unparked castle
// stands, the HOME gather/craft wait — the castle is the project (g0z epic;
// night shelter at the castle exists, g0z.21). Work-mode house (no castle)
// is unchanged, and a built home keeps its top-ups; build/beds carry their
// own castleFirst vetoes. The watchdog's explicit houseStep unlock still
// lifts build/beds past this. Reason-scoped (core-1 fix): the veto names
// only the home-budget reason — the kit path (vmzq.17 castle chop, craft
// batch/table while the kit is incomplete) still runs on unbuilt homes.
function houseChainVetoed(ctx) {
  try {
    if (!castleFirst(ctx)) return false
    const home = ctx && ctx.home
    return !home || home.built !== true
  } catch (_) {
    return false
  }
}

// Kit-path chop kind (idkcraft-qxql.2 core-1 fix): the vmzq.17 clause — a
// -none/-some castle word (torch excluded: it wants coal, not logs;
// blocked/clear/finish/batch never chop) with a short log load. Single
// source for MENU.gather.feasible and the stepWhy wording.
function castleChopKind(facts) {
  try {
    if (typeof facts.castle !== 'string') return null
    const m = /^(stone|planks|frame|door|fence|chest|white_stripe|red_stripe)-(none|some)$/.exec(facts.castle)
    if (!m || (facts.logs || 0) >= NEED_LOGS) return null
    return require('./castle').LIGHTHOUSE_MATERIALS[m[1]]?.fallback || m[1]
  } catch (_) {
    return null
  }
}

// Stock-first fetch cover (idkcraft-2ket): true when remembered chest stock
// (home/site/castle last-read snapshots, cheststock.js) covers the kind's
// live fetch shortfall AND the fetch leg would actually open to withdraw it.
// Reads demand() — the fetch planner, the same formula the castleFetchGo
// gate uses — and counts the kind's direct chest goods (chestNames' first
// list: finished items, planks, stone, logs for frame). No log conversion:
// logs still chop as today. The open check matters: a pickless stone word, a
// night tick, or a laying castle closes the fetch leg, and skipping the kit
// chop then would strand the pickaxe/table rebuild. Single source for
// MENU.gather.feasible and the stepWhy wording. Fail-open: anything
// unreadable reads uncovered, so the chop runs as today.
function fetchKindCovered(facts, bot, ctx, kind) {
  try {
    if (!kind) return false
    // A closed fetch never withdraws: chop as before (major 01-review).
    if (!castleFetchGo(facts, bot, ctx)) return false
    const cf = require('./behaviours/castlefetch')
    const d = typeof cf.demand === 'function' ? cf.demand(bot, ctx) : null
    if (!d || d.kind !== kind || !(d.short > 0)) return false
    const lists = typeof cf.chestNames === 'function' ? cf.chestNames(bot, kind) : null
    if (!Array.isArray(lists) || lists.length === 0 || !Array.isArray(lists[0]) || lists[0].length === 0) return false
    return require('./cheststock').fetchStockOf(ctx, lists[0], bot, kind) >= d.short
  } catch (_) {
    return false
  }
}

// Kit-path craft gate (idkcraft-qxql.2 core-1 fix): true while craft can
// still advance an incomplete kit — the batch converts a chopped load and
// the table branch arms the equip chain (a broken or missing pickaxe still
// needs equip; only the home-build reason goes). A finished kit reads as
// home-budget and waits. Single source for MENU.craft.feasible and stepWhy.
function kitCraftGo(facts, bot, ctx) {
  try {
    if (facts && facts.rearm) return true // vmzq.37 pickless castle, buried
    const upgrade = equipUpgradeDue(bot, ctx)
    if (!upgrade && !(((facts.sword || 0) <= 0) || ((facts.pickaxe || 0) <= 0))) return false
    return !!upgrade || !!equipWant(facts)
  } catch (_) {
    return false
  }
}

// Which missing tool can actually complete now (atl.6 + revmux round-1):
// the pickaxe needs 3 rock (cobble or ~5 plank-equivalents, since 2 planks
// go to sticks) plus 2 sticks-or-material; the sword 2 rock plus 1 stick.
// Single source for MENU.equip.feasible and the stepWhy wording, in the
// behaviour's pickaxe-first order (offering the sword while the pickaxe is
// missing AND uncompletable would fail at once in toolOp).
function equipWant(facts) {
  const sticks = facts.sticks || 0
  const planks = facts.planks || 0
  const logs = facts.logs || 0
  const cobble = facts.cobble || 0
  const equiv = planks + logs * 4
  const stick2 = sticks >= 2 || planks >= 2 || logs >= 1
  const stick1 = sticks >= 1 || planks >= 2 || logs >= 1
  if ((facts.pickaxe || 0) <= 0) {
    return (cobble >= 3 || equiv >= 5) && stick2 ? 'pickaxe' : null
  }
  if ((facts.sword || 0) <= 0) {
    return (cobble >= 2 || equiv >= 3) && stick1 ? 'sword' : null
  }
  return null
}

// Pickaxe-upgrade diversion (x15): wooden/golden in hand, the stone chain
// affordable, and the behaviour's own table probe passing — the SAME probe
// equip() runs before crafting, so the gate can never divert where the
// behaviour would dig or finish done (an optimistic claim here wedged the
// menu into an instant-done re-pick loop, revmux 01). Single source for
// MENU.equip.feasible and the stepWhy wording; deferred require (same
// equip->craft->goal cycle as the SCAFFOLD_LOW read in feasible).
function equipUpgradeDue(bot, ctx) {
  try {
    const equipMod = require('./behaviours/equip')
    return !!equipMod.stoneUpgradeDue(bot) && !!equipMod.tableReady(bot, ctx)
  } catch (_) {
    return false
  }
}

// A claimed table station the world still shows (h9z): the claim plus a
// live block read, furnace-furnaceReady precedent. A verified-different
// block (air: mined table) is a ghost and reads as no station, so craft
// rebuilds from planks instead of equip failing no-table forever. Null or
// a throwing read keeps the claim: an unloaded chunk is unknown, never
// gone — a bot far from home must not rebuild tables every trip.
function stationStanding(bot, pos) {
  try {
    if (!pos || typeof pos.x !== 'number') return false
    let block = null
    try {
      block = bot && bot.blockAt ? bot.blockAt(new Vec3(pos.x, pos.y, pos.z)) : null
    } catch (_) {
      return true
    }
    if (!block) return true
    return block.name === 'crafting_table'
  } catch (_) {
    return true
  }
}

// While build can lay the house table, equip's table item belongs to build
// (h9z): a homeless bot yields so build founds the site and lays it there;
// a sited bot yields while the blueprint table cell stands empty. A stood,
// skipped (refused x3), or unlayable cell releases the item to the roadside
// branch, as does an unregistered or infeasible build — equip must never
// wait on a step that cannot run.
function tableYieldToBuild(facts, bot, ctx) {
  try {
    if (!registered('build')) return false
    let feasible = false
    try {
      feasible = !!MENU.build.feasible(facts, bot, ctx)
    } catch (_) {
      return false
    }
    if (!feasible) return false
    const home = ctx && ctx.home
    if (!home || !home.site) return true
    const skip = Array.isArray(ctx.buildSkip) ? ctx.buildSkip : []
    if (skip.includes(0)) return false
    return !buildMod.cellDone(bot, home, buildMod.blueprintFor(home)[0])
  } catch (_) {
    return false
  }
}

// Night death-march guard (idkcraft-ipn.12): without a bed the respawn is
// world spawn (~230 blocks from home in prod), and a night gohome march
// through the dark dies again and again (prod: 53 of 62 deaths in gohome).
// At night the bot only walks home when close; far from home it shelters in
// place till dawn. Dusk still marches at any distance (the going-home
// window) — nightfall forces a still-far march into shelter past the
// gohome stickiness (the night-far force). Range is the retreat chain's
// (single source: beyond it a walk through mobs is a death march).
// Unreadable position reads near: the old march, never a new hold.
function nightFarFromHome(bot, ctx) {
  try {
    const range = require('./behaviours/retreat').HOME_WALK_RANGE || 96
    const bp = bot && bot.entity && bot.entity.position
    const nh = residence.nightHome(ctx, bp) // g0z.59: the castle covering an unbuilt house
    const site = nh && nh.site
    if (!site || typeof site.x !== 'number' || !bp || typeof bp.x !== 'number') return false
    return Math.hypot(bp.x - site.x, bp.z - site.z) > range
  } catch (_) {
    return false
  }
}
// Dusk knock-off range (idkcraft-vd93): dusk is 1000 ticks (~50 s) and a
// march still inside the night-far ring at nightfall keeps walking (night
// gohome stays feasible there). Past the ring plus one dusk walk the
// march cannot arrive: nightfall catches it in open country, the night-far
// force pillars it mid-route, and the bot never sleeps — while the safe
// site shelter (g0z.21, vmzq.19) is lost. So the dusk lift of the
// castle-night vetoes applies only in range; a far castle keeps the site
// shelter. The walk budget (150, ~35 s at 4.3 blocks/s) keeps margin for
// path detours and decide latency (revmux 03-after-fix). Anchored on
// ctx.home (where gohome walks), not the nightHome covering (which may be
// the castle itself).
const DUSK_WALK_BLOCKS = 150
function activeCarpet(ctx, facts) {
  return ctx.step === 'carpet' && !isFinished(ctx.stepStatus) &&
    facts.health >= 16 && !(Date.now() - ctx.lastHurtAt < 5000)
}

function activePasture(ctx, facts) {
  return ctx.step === 'farmbuild' && ctx.farmBuild?.pasture && ctx.farmBuild.site &&
    facts.health >= 16 && !(Date.now() - ctx.lastHurtAt < 5000)
}

// A long walk started at dusk can still be outside the night ring at
// nightfall. Allow another minute of daylight. Fight and immediate retreat
// already had first refusal in the ticker. Keep the remote castle's shelter.
function dayReturn(bot, ctx, facts) {
  if (process.env.BOT_BODY !== 'baritone' || facts.time !== 'day' || facts.inside === 'yes' ||
      ctx.eatInFlight || ctx.bring?.chestInFlight || Date.now() - ctx.stepFail?.gohome?.at < 30_000) return null
  const bp = bot.entity?.position
  const home = residence.nightHome(ctx, bp)
  if (!bp || !home?.built || !home.site || castleNight(bot, ctx) || castleSiteNight(bot, ctx)) return null
  const distance = Math.hypot(bp.x - home.site.x, bp.z - home.site.z)
  // Keep the last minute of daylight for an urgent meal walk.
  const starving = ctx.step === 'foodRecovery' && ctx.foodRecovery?.valid && bot.food < 6
  if (!starving && bot.time?.timeOfDay >= 10800 && distance > require('./behaviours/retreat').HOME_WALK_RANGE) return 'early-dusk'
  // The castle site is a corner. Crossing the gate can already put it
  // 32 blocks away, retriggering a long-distance retreat on every exit.
  // Only exempt the gate approach. Walks along the fence still need retreat.
  if (facts.health >= 12 && home.kind === 'castle' && home.door) {
    const dx = bp.x - home.door.x
    const dz = bp.z - home.door.z
    const lateral = home.rot % 2 ? dz : dx
    if (Math.abs(lateral) < 4 && Math.hypot(dx, dz) < 10) return null
  }
  // A 16-block warning at the gate can send the same hungry worker
  // home every few seconds. Combat and immediate retreat run first.
  const meal = ctx.step === 'foodRecovery' && ctx.foodRecovery?.valid &&
    (bot.food < 6 || ctx.foodRecovery.phase === 'harvest') && !(Date.now() - ctx.lastHurtAt < 5000)
  // Lift, carpet and pasture crews cross caves on the way out and while
  // restocking. Leave immediate combat in charge while healthy.
  const tower = (ctx.step === 'castle' || ctx.step === 'gocastle') && towerCleanup(ctx)
  const sweeping = tower && facts.health >= 16 && !(Date.now() - ctx.lastHurtAt < 5000)
  if (distance >= 32 && threatNear(bot, meal || sweeping || activePasture(ctx, facts) || activeCarpet(ctx, facts) ? 5 : 16, facts.health < 12 ? 1 : 2, ctx)) return 'hostiles'
  return null
}

function duskKnockoff(bot, ctx) {
  try {
    const range = (require('./behaviours/retreat').HOME_WALK_RANGE || 96) + DUSK_WALK_BLOCKS
    const h = ctx && ctx.home && ctx.home.site
    const bp = bot && bot.entity && bot.entity.position
    if (!h || typeof h.x !== 'number' || !bp || typeof bp.x !== 'number') return false
    // A teammate can skip the night before a distant prep worker even reaches home.
    if (ctx.castle?.fleetProject && ctx.castle.phase === 'prep' && nightFarFromHome(bot, ctx) &&
        castleSiteNight(bot, ctx)) {
      const beds = require('./behaviours/beds')
      if (beds.findBedItem(bot, null)) return false
      // sitebed may have just placed the last carried bed. Match shelter's
      // two-block check in any orientation, without trusting unloaded claims.
      const bed = ctx.castle.siteBed
      if (bed && Math.hypot(bp.x - bed.x, bp.y - bed.y, bp.z - bed.z) <= 32) {
        const foot = new Vec3(bed.x, bed.y, bed.z)
        if ([0, 1, 2, 3].some(f => beds.bedAt(bot, foot, f))) return false
      }
    }
    return Math.hypot(bp.x - h.x, bp.z - h.z) <= range
  } catch (_) {
    return false
  }
}

// Per-night gohome latch (idkcraft-xhqv): gohome is self-advancing (never
// held by failHolds), so a door that will not open or a hole it cannot
// reach failed and re-picked at the same spot till dawn. GOHOME_LATCH_FAILS
// failures within REFAIL_DIST of each other latch gohome out for the night;
// shelter takes it near home too. Stamped with the MC day (dusk and night
// share one, dawn bumps it), so a latch from a night the work loop never
// saw end (follow/comehome across dawn) is stale, not inherited (revmux 01).
const GOHOME_LATCH_FAILS = 2
function mcDay(bot) {
  const d = bot && bot.time && bot.time.day
  return typeof d === 'number' ? d : null
}
function gohomeLatched(ctx, bot) {
  const gl = ctx && ctx.gohomeLatch
  return !!gl && gl.day === mcDay(bot) && gl.fails >= GOHOME_LATCH_FAILS
}
function noteGohomeFail(ctx, bot, status) {
  const bp = bot && bot.entity && bot.entity.position
  const pos = bp && typeof bp.x === 'number' ? { x: bp.x, y: bp.y, z: bp.z } : null
  const day = mcDay(bot)
  const gl = ctx.gohomeLatch && ctx.gohomeLatch.day === day ? ctx.gohomeLatch : null
  // Unreadable position counts as the same spot (holds, like failHolds).
  const same = !!gl && (!gl.pos || !pos || Math.hypot(pos.x - gl.pos.x, pos.z - gl.pos.z) <= REFAIL_DIST)
  // g0z.57: band failures count per night, wherever they happen.
  const band = (gl ? gl.band | 0 : 0) + (castleBandHome(bot, ctx) ? 1 : 0)
  ctx.gohomeLatch = same ? { fails: gl.fails + 1, pos: gl.pos || pos, day, band } : { fails: 1, pos, day, band }
  if (band === BAND_GOHOME_FAILS && (!gl || (gl.band | 0) < band)) console.log(`goal gohome castle band spent fails=${band} status=${status}`)
  if (ctx.gohomeLatch.fails === GOHOME_LATCH_FAILS) {
    const f = (p) => (p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : '?')
    console.log(`goal gohome latched for the night fails=${ctx.gohomeLatch.fails} status=${status} pos=${f(pos)}`)
  }
}
// Castle night (idkcraft-g0z.21): prod built a castle 113 blocks from
// home and spent the nights marching between them (gohome failed x46,
// deaths clustered on the night transitions). While an unfinished,
// unparked castle stands far from home and the bot works at it, the night
// is spent in the shelter step by the site — from dusk, so the dusk march
// never starts — and dawn finds it at the castle. The shelter's dig-in
// already vetoes castle-protected cells (recover.digInVeto).
// ponytail: distance to the site centre; a per-cell footprint test if a
// big site ever needs it.
const CASTLE_NIGHT_DIST = 48
// Castle-site centre (the footprint middle, not the corner): shared by the
// two night rules below (vmzq.19 R2).
function castleSiteCentre(st) {
  let cx = st.site.x
  let cz = st.site.z
  try {
    const { w, d } = require('./castle').siteDimensions(st.rot | 0, st.blueprintVersion)
    cx += w / 2
    cz += d / 2
  } catch (_) { /* corner */ }
  return { x: cx, z: cz }
}
// The castle stands far from the house (vmzq.19 R2, major 1): a castle
// next to the house never anchors the night — the bot walks in.
function castleFarFromHome(ctx) {
  try {
    const st = ctx && ctx.castle
    const h = ctx && ctx.home && ctx.home.site
    if (!st || !st.site || typeof st.site.x !== 'number' || !h || typeof h.x !== 'number') return false
    const c = castleSiteCentre(st)
    return Math.hypot(c.x - h.x, c.z - h.z) > CASTLE_NIGHT_DIST
  } catch (_) {
    return false
  }
}
function castleNight(bot, ctx) {
  try {
    const st = ctx && ctx.castle
    const c = st && st.site
    const h = ctx.home && ctx.home.site
    const bp = bot && bot.entity && bot.entity.position
    if (!c || !h || !bp || typeof c.x !== 'number' || typeof h.x !== 'number' || typeof bp.x !== 'number') return false
    if (st.parked || st.phase === 'complete') return false
    const cc = castleSiteCentre(st)
    return Math.hypot(cc.x - h.x, cc.z - h.z) > CASTLE_NIGHT_DIST &&
      Math.hypot(bp.x - h.x, bp.z - h.z) > CASTLE_NIGHT_DIST &&
      Math.hypot(bp.x - cc.x, bp.z - cc.z) <= CASTLE_NIGHT_DIST
  } catch (_) {
    return false
  }
}
// Shelter owns the night when home is too far to walk, gohome is latched,
// or the bot is at its far castle.
function shelterOwns(bot, ctx) {
  return nightFarFromHome(bot, ctx) || gohomeLatched(ctx, bot) || castleNight(bot, ctx)
}
// Castle-site night (idkcraft-vmzq.19): while an unfinished, unparked
// castle stands FAR from home and the bot is away from home, dusk and
// night belong to the site — run3's dusk gohome marched 500 blocks at
// every dusk (twice caught mid-map) and the latched night looped at the
// house. castleNight above only fires within 48 of the site; this fires
// anywhere away from home, so a bot caught mid-map pillars in place
// instead of marching. Near home — or with the castle next to the house
// (R2 major 1: a 60-block dusk walk to a standing house beats a pillar) —
// the old steps win (walk in, stay). Homeless (idkcraft-vmzq.32: fresh
// memory, and build — the only siter — is castle-vetoed; the rig spawn is
// quarried, no flat 7x6 site) the night is the shelter's anywhere: there
// is no house to walk to (rig: 113 deaths working every night).
// Unbuilt home (vmzq.30): near a SITED-but-unbuilt home the old steps
// cannot run either (gohome/stay need built), and working the dark
// there dies (run6, rig: zombie spawn-loops) — so the night belongs to
// shelter in place at any distance, even next to the house or the site.
function castleSiteNight(bot, ctx) {
  try {
    // A TASK-parked castle is still the owner's work goal (prod 2026-11-14:
    // a park sent the dusk march 500 blocks to the old house) — owner parks
    // (no taskPark episode) release the night as before.
    const st = ctx && ctx.castle
    const taskParkedCastle = !!(st && st.taskPark && st.site && typeof st.site.x === 'number' && st.phase !== 'complete')
    if (!castleFirst(ctx) && !taskParkedCastle) return false
    if (!(ctx.home && ctx.home.site)) return true
    const h = ctx && ctx.home && ctx.home.site
    const bp = bot && bot.entity && bot.entity.position
    if (!h || typeof h.x !== 'number' || !bp || typeof bp.x !== 'number') return false
    if (ctx.home.built !== true) return true
    if (!castleFarFromHome(ctx)) return false
    return Math.hypot(bp.x - h.x, bp.z - h.z) > CASTLE_NIGHT_DIST
  } catch (_) {
    return false
  }
}
// Castle band night (idkcraft-g0z.57, owner 2026-10-14): at night the bot
// is INSIDE the castle or its house, never sheltering at the fence ring —
// a pillar/pit there drew creepers that blew fence rows and the entrance
// (prod 10-09..10-14: gohome failed from a pit by the fence, latched, and
// the shelter pillared on the ring). In the castle's night band
// (castle.nightBand) with a built home in walking range, gohome owns the
// night past the xhqv latch — for BAND_GOHOME_FAILS band failures a night
// (gohome is self-advancing: an unbounded override would re-pick a dead
// walk till dawn). Spent, or with nothing to be inside of (unbuilt home, a
// house past the walk range), the shelter takes the night and walks out of
// the band before it digs in (home.js shelter).
const BAND_GOHOME_FAILS = 6
function castleBandHome(bot, ctx) {
  try {
    const bp = bot && bot.entity && bot.entity.position
    const h = residence.nightHome(ctx, bp) // g0z.59: the castle covering an unbuilt house
    if (!h || !h.site || h.built !== true) return false
    const gl = ctx.gohomeLatch
    if (gl && gl.day === mcDay(bot) && (gl.band | 0) >= BAND_GOHOME_FAILS) return false
    if (nightFarFromHome(bot, ctx)) return false
    // g0z.59: v2 keeps no castle of its own — the peer record's band.
    return require('./castle').nightBand(ctx.castle && ctx.castle.site ? ctx.castle : ctx.peerCastle, bp)
  } catch (_) {
    return false
  }
}
// A re-opened house (rw4.19 clear / neuc.65.6.1 hole: built flipped false,
// walls and roof still stand) whose repair build can take tonight — then
// build digs the bump and stay sleeps inside (idkcraft-pr98: HOUSE-BUMP dug
// in outside). Build held/hurt/short keeps the homeless shelter (revmux 01),
// and a running night shelter keeps the night (02: no climb-out on a hold flip).
function repairTakesNight(facts, bot, ctx) {
  const home = ctx && ctx.home
  if (facts.time === 'night' && ctx && ctx.step === 'shelter') return false
  try { return !!(home && home.site && buildMod.isComplete(bot, home) && MENU.build.feasible(facts, bot, ctx)) } catch (_) { return false }
}
// Shelter fits now: the night it owns, a castle dusk (g0z.21), or dusk and
// night away from home with an active castle (vmzq.19, castleSiteNight) —
// the stickiness and the night-near force below read this too, so a
// mid-map dusk shelter holds instead of re-deciding every tick.
function shelterFits(facts, bot, ctx) {
  const t = facts && facts.time
  if (castleBandHome(bot, ctx)) return false // g0z.57: never at the fence ring
  // Homeless night (neuc.65.3, family A): with home none or an unbuilt
  // site (facts.home reads 'built' when a castle covers the night, g0z.59)
  // gohome/stay cannot run, and the old built gate left NO night step —
  // prod 10-14 worked the dark at world spawn and died every 30-90 s.
  // Shelter in place from dusk; dawn ends it (the step's own day done).
  if ((t === 'dusk' || t === 'night') && facts.home !== 'built' && !repairTakesNight(facts, bot, ctx)) return true
  return (t === 'night' && shelterOwns(bot, ctx)) || (t === 'dusk' && castleNight(bot, ctx)) ||
    ((t === 'dusk' || t === 'night') && castleSiteNight(bot, ctx))
}

// Priority order (epic rw4 + atl.2 + atl.6): night steps first, then the
// castle chain (vmzq.19: castlefetch, castle — an ordered castle outranks
// the house chain, which run3 proved by losing every day to beds/build at
// the far house while the castle never laid a cell), then craft, rearm
// (equip), build, gather, then unload (deliver), dig (forage), search
// (explore), rest last. The return-to-site walk (vmzq.50) heads the
// chain: displaced, walking back beats fetching at spawn.
// goalFsm is pure priority over the feasible names it is given.
// An async window op (craft/equip/stockpile click) is running: the FSM
// holds its step and the residence switch (g0z.29, orders.js) waits.
function opInFlight(ctx) {
  return !!ctx && !!(ctx.acquire?.buildChestBusy || ctx.equipInFlight || ctx.craftInFlight || ctx.stockpileInFlight || ctx.lightCraftInFlight || ctx.gearInFlight || ctx.furnaceInFlight)
}

const { STEP_ORDER } = require('./plan-consts') // oqul.5: leaf, re-exported below
// Alone-explore cap (idkcraft-dxl): without players the bot must not wander
// past this many blocks from home — new chunks bloat the host disk. Read by
// atl.1 explore.js when it lands; until then no behaviour consumes it.
const AUTONOMOUS_EXPLORE_RADIUS = 256

// Adopt a house built by an earlier run: a door within 32 of spawn means
// home; findBlocks may return the UPPER half, so step down when the block
// below is also a door. Since jr2.1 the door fits two origins —
// door − (3,0,0) for a v2 house, door − (1,0,0) for a v1 hut — told apart
// by the corner columns (see isV2House). A lone v1 hut reads air there. An
// unreadable probe (dark neighbour chunk) skips the candidate — the callers
// wait for chunks and retry — instead of misreading the version: a v2
// house read as v1 would run the v1 repair plan at the wrong origin (the
// door itself is shared, but the walls, table cell and spots all shift).
// A door alone is not a house (idkcraft-6bl): the candidate origin must
// hold the workbench at its plan cell plus ADOPT_QUORUM plan cells with
// the RIGHT block (cellDone kind match — planks/table/door at exact
// offsets, never mere non-air), else the door is foreign and the scan
// moves to the next door. The table is the discriminator: no vanilla
// structure generates a crafting table, while our build lays it FIRST,
// before the door (plan[0] on both blueprints) — so any door-carrying
// own house attempted it, and a count alone cannot separate: the live
// 6bl structure scores 26+ plank matches, above an own mid-build house
// (v1: 13, v2: 23). Accepted tail: an own house whose table was mined
// (or skipped) meets a wiped memory with a reject and founds a new site
// instead of repairing — the safe direction. Dark cells read as
// mismatches: a dark own house misses and the callers retry once chunks
// stream in.
// built is exact, not lax (idkcraft-hlf): done means the repair plan is
// empty — the same nextCellIdx===-1 definition the build step and the
// work-tick revalidation use. The old any-non-air presence called
// terrain-filled cells done and froze half-verdicts with no retry.
const ADOPT_QUORUM = 10
// Distinct doors tried per adopt scan: with rejection now possible the
// nearest door may be foreign while ours stands behind it — first passing
// wins. findBlocks returns both halves of every door, so the scan reads
// twice the budget and dedupes to lower halves below (revmux 01 minors:
// 5 raw hits cover ~2.5 doors, and 3 nearer foreign doors would fill it).
const ADOPT_DOORS = 5
function adoptHome(bot) {
  try {
    const spawn = bot && bot.spawnPoint
    if (!spawn || typeof spawn.x !== 'number') return null
    const found = bot.findBlocks({
      matching: (b) => !!b && typeof b.name === 'string' && b.name.endsWith('_door'),
      maxDistance: 32,
      count: ADOPT_DOORS * 2,
    })
    if (!found || !found.length) return null
    const tried = new Set()
    for (const door of found) {
      if (tried.size >= ADOPT_DOORS) break
      const lo = doorLower(bot, door)
      const key = `${lo.x},${lo.y},${lo.z}`
      if (tried.has(key)) continue
      tried.add(key)
      const home = tryAdoptDoor(bot, door)
      if (home) {
        try { bot.chat(`my home is at ${home.site.x} ${home.site.y} ${home.site.z}`) } catch (_) { /* chat best-effort */ }
        return home
      }
    }
    return null
  } catch (_) {
    return null
  }
}

// Lower-half normalize: findBlocks may return the UPPER half, so step down
// when the block below is also a door. Shared by the scan dedupe above and
// the per-door verify below.
function doorLower(bot, at) {
  let dx = Math.floor(at.x)
  let dy = Math.floor(at.y)
  let dz = Math.floor(at.z)
  try {
    const below = bot.blockAt(new Vec3(dx, dy - 1, dz))
    if (below && typeof below.name === 'string' && below.name.endsWith('_door')) dy--
  } catch (_) { /* keep as found */ }
  return { x: dx, y: dy, z: dz }
}

function tryAdoptDoor(bot, at) {
  const lo = doorLower(bot, at)
  const dx = lo.x
  const dy = lo.y
  const dz = lo.z
  const v2 = isV2House(bot, dx, dy, dz)
  if (v2 == null) return null // probe dark: next door, callers retry later
  const home = v2 ? makeHome(dx - 3, dy, dz, 2) : makeHome(dx - 1, dy, dz, 1)
  const plan = buildMod.blueprintFor(home)
  // The workbench first: our build lays it before the door, no vanilla
  // structure has one — a missing table is a foreign door, full stop.
  if (!buildMod.cellDone(bot, home, plan[0])) return null
  let kindred = 0
  for (const cell of plan) {
    try {
      // Fill cells carry no authorship evidence (revmux 01 body-2): dirt
      // under a foreign door reads done, so counting them spends 5 of the
      // 10 quorum points on mere terrain. Clear cells (rw4.19) likewise:
      // any air interior reads done.
      if (cell.kind !== 'fill' && cell.kind !== 'clear' && buildMod.cellDone(bot, home, cell)) kindred++
    } catch (_) { /* unscannable reads as mismatch */ }
  }
  if (kindred < ADOPT_QUORUM) return null // foreign door: keep looking
  // Claim the table coords only when the workbench block is really there
  // (same placed-station contract as a fresh site).
  try {
    const t = plan[0]
    const tb = bot.blockAt(new Vec3(home.site.x + t.dx, home.site.y + t.dy, home.site.z + t.dz))
    if (tb && tb.name === 'crafting_table') {
      home.table = new Vec3(home.site.x + t.dx, home.site.y + t.dy, home.site.z + t.dz)
    }
  } catch (_) { /* unverifiable: leave unclaimed */ }
  home.built = buildMod.nextCellIdx(bot, home, []) === -1
  return home
}

function goalFacts(bot, ctx, timing) {
  timing?.enter('facts:inventory')
  try { return readGoalFacts(bot, ctx, timing) } finally { timing?.enter('decision') }
}

function readGoalFacts(bot, ctx, timing) {
  const time = timeWord(bot) || 'day'
  const logs = countItems(bot, (n) => n.endsWith('_log'))
  const planks = countItems(bot, (n) => n.endsWith('_planks'))
  const table = countItems(bot, (n) => n === 'crafting_table')
  const door = countItems(bot, (n) => n.endsWith('_door'))
  const sword = countItems(bot, (n) => n.endsWith('_sword'))
  const pickaxe = countItems(bot, (n) => n.endsWith('_pickaxe'))
  // Pickaxe rank word (rwuu): the state text tells no/wood/stone apart so
  // the equip criterion can match the wooden->stone upgrade. Read locally
  // (the bring.js PICKAXE_RANK mirror precedent — equip.js owns the copy).
  let pickWord = 'no'
  try {
    const held = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    if (Array.isArray(held)) {
      let rank = -1
      for (const i of held) {
        const m = i && typeof i.name === 'string' && i.name.match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
        if (m) rank = Math.max(rank, m[1] === 'wooden' || m[1] === 'golden' ? 0 : 1)
      }
      pickWord = rank < 0 ? 'no' : rank === 0 ? 'wood' : 'stone'
    }
  } catch (_) { /* unreadable inventory reads as no */ }
  const cobble = countItems(bot, (n) => n === 'cobblestone')
  const sticks = countItems(bot, (n) => n === 'stick')
  const coal = countItems(bot, (n) => n === 'coal' || n === 'charcoal')
  const charcoal = countItems(bot, (n) => n === 'charcoal') // 33vm: coal above holds both; light spends charcoal past the reserve
  const torches = countItems(bot, (n) => n === 'torch')
  const scaffold = countItems(bot, (n) => n === 'dirt' || require('./castle').isStone(n)) // vmzq.38: one stone set
  const ironOre = countItems(bot, (n) => n === 'raw_iron')
  const ingots = countItems(bot, (n) => n === 'iron_ingot')
  const diamonds = countItems(bot, (n) => n === 'diamond')
  const ironPick = countItems(bot, (n) => n === 'iron_pickaxe')
  const ironSword = countItems(bot, (n) => n === 'iron_sword')
  const diamondPick = countItems(bot, (n) => n === 'diamond_pickaxe')
  const diamondSword = countItems(bot, (n) => n === 'diamond_sword')
  const bucket = countItems(bot, (n) => n === 'bucket')
  const waterBucket = countItems(bot, (n) => n === 'water_bucket')
  // Armour (ipn.6): pack counts under the piece name (tools convention),
  // worn counts beside them — the menu must read done once the set is on
  // the body (else gear stays feasible forever and starves the steps
  // below it), while owner math stays pack-only (revmux 01 core-1/body-1:
  // a worn self piece must never hold a tossed spare in 'hand').
  const armor = (name) => countItems(bot, (n) => n === name)
  const ironHelmet = armor('iron_helmet')
  const ironChestplate = armor('iron_chestplate')
  const ironLeggings = armor('iron_leggings')
  const ironBoots = armor('iron_boots')
  const diamondHelmet = armor('diamond_helmet')
  const diamondChestplate = armor('diamond_chestplate')
  const diamondLeggings = armor('diamond_leggings')
  const diamondBoots = armor('diamond_boots')
  const wornIronHelmet = wornItems(bot, 'iron_helmet')
  const wornIronChestplate = wornItems(bot, 'iron_chestplate')
  const wornIronLeggings = wornItems(bot, 'iron_leggings')
  const wornIronBoots = wornItems(bot, 'iron_boots')
  const wornDiamondHelmet = wornItems(bot, 'diamond_helmet')
  const wornDiamondChestplate = wornItems(bot, 'diamond_chestplate')
  const wornDiamondLeggings = wornItems(bot, 'diamond_leggings')
  const wornDiamondBoots = wornItems(bot, 'diamond_boots')
  const furnaceItem = countItems(bot, (n) => n === 'furnace')
  // Top single-wood plank count: recipes cannot mix wood types (see above).
  let maxPlanks = 0
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
    const perWood = {}
    if (Array.isArray(items)) {
      for (const i of items) {
        if (!i || typeof i.name !== 'string' || !i.name.endsWith('_planks')) continue
        perWood[i.name] = (perWood[i.name] || 0) + (typeof i.count === 'number' ? i.count : 1)
      }
      for (const n of Object.values(perWood)) {
        if (n > maxPlanks) maxPlanks = n
      }
    }
  } catch (_) { /* inventory not ready: 0 */ }
  timing?.enter('facts:residence')
  let home = !ctx || !ctx.home ? 'none' : ctx.home.built ? 'built' : 'site'
  // Night residence (g0z.59): an unbuilt house with a complete castle in
  // range reads built at dusk and night — the night steps go to the castle
  // (residence.nightHome); by day the house order reads its own site.
  let nightHomeRec = ctx && ctx.home
  try {
    nightHomeRec = residence.nightHome(ctx, bot && bot.entity && bot.entity.position)
    if (time !== 'day' && nightHomeRec && nightHomeRec !== ctx.home) home = 'built'
  } catch (_) { /* the house reads as before */ }
  // Unlit torch spots around the house (rw4.13 light step): scanned like
  // the build remainder, so the step ends when the ring burns.
  timing?.enter('facts:lighting')
  let unlit = 0
  try {
    const hh = ctx && ctx.home
    const lm = require('./behaviours/light')
    if (hh && hh.site) unlit = lm.countUnlit(bot, hh, ctx.lightSkip) + lm.zoneUnlit(bot, ctx)
  } catch (_) { /* unscannable reads as lit: light yields, nothing churns */ }
  // Residence floors (g0z.28 residence.interior; hut/house: the floored
  // ctx.home.interior box). One predicate with home.isInside (revmux
  // jr2.3-02): a raw float read the back row outside while the helper read
  // it inside — gohome then finished 'done' and was re-picked all night.
  let inside = 'no'
  try {
    const bp = bot && bot.entity && bot.entity.position
    const home = time !== 'day' ? nightHomeRec : ctx && ctx.home
    if (bp && home && residence.of(home).interior(home, bp)) inside = 'yes'
  } catch (_) { /* not inside */ }
  // A station the equip step placed also counts (atl.6): otherwise the
  // craft step rebuilds a table from planks every time equip places one.
  // Both claims verify against the world (h9z): a ghost (mined table)
  // reads as no station so craft rebuilds instead of equip failing
  // no-table forever; an unloaded chunk keeps its claim (stationStanding).
  timing?.enter('facts:tables')
  const tablePlaced = stationStanding(bot, ctx && ctx.home && ctx.home.table) ||
    stationStanding(bot, ctx && ctx.claimedTable) ||
    !!require('./behaviours/tablespot').tableStation(bot, ctx, { far: false })
  // neuc.47: the house table cell stands (claimed or not yet): no new table.
  let houseTable = false
  try { houseTable = !!buildMod.houseTableAt(bot, ctx && ctx.home) } catch (_) { houseTable = false }
  // neuc.41: the house table cell still wants a table item, whatever
  // station stands elsewhere (craft makes one; build lays it).
  let tableOwed = false
  try { tableOwed = buildMod.houseTableOwed(bot, ctx && ctx.home, ctx && ctx.buildSkip) } catch (_) { tableOwed = false }
  // Home chest (atl.14): adopted coords, the no-chest todo, batched live
  // surplus, and the full park. Surplus flips only past SURPLUS_BATCH:
  // banking preempts forage, so one dug block must not re-fire the
  // decision mid-vein (revmux 02-review; craft batch-gate precedent).
  timing?.enter('facts:stockpile')
  let chest = 'no'
  try { if (ctx && ctx.home && ctx.home.chest) chest = 'yes' } catch (_) { /* unadopted */ }
  let chestTodo = 'none'
  try { chestTodo = stockpileMod.chestTodo(bot, ctx, maxPlanks) } catch (_) { /* undecidable */ }
  let surplus = 'no'
  try {
    const batch = (stockpileMod && stockpileMod.SURPLUS_BATCH) || 16
    if (stockpileMod.surplusCount(bot, ctx) >= batch) surplus = 'yes'
  } catch (_) { /* no surplus */ }
  // Furnace claim (ipn.1 station, chest/table contract): set when the block
  // stands. Handover (ipn.3): forged owner goods still on hand flip the
  // stockpile step while the batch gate would never fire.
  let furnace = 'no'
  try {
    if (ctx && ctx.home && ctx.home.furnace) furnace = 'yes'
  } catch (_) { /* unclaimed */ }
  let gearHandover = 'none'
  try {
    if (require('./behaviours/gear').handoverWaiting(bot, ctx)) gearHandover = 'waiting'
  } catch (_) { /* none waiting */ }
  // The chest seal (full flag or blocked-open error, whichever is newer)
  // parks the step for CHEST_FULL_RETRY_MS so a hand-emptied chest re-arms
  // without a bring fetch or a restart (01-review). An expired seal
  // re-arms only near home: no cross-map trip for a probably-still-sealed
  // chest (02-review) — gohome brings the body back nightly anyway. The
  // seal needs an adopted chest: an unadopted one must re-place, never
  // park on a stale flag (03-review).
  let chestParked = false
  try { chestParked = stockpileMod.homeChestParked(bot, ctx) } catch (_) { /* not parked */ }
  timing?.enter('facts:forage')
  let known = 'none'
  try {
    if (forageMod.planForage(bot, ctx)) known = 'near'
  } catch (_) { /* no plan: explore owns that */ }
  timing?.enter('facts:delivery')
  let haul = 'none'
  try {
    if (deliverMod.haulTotal(bot, ctx) > 0) haul = 'waiting'
  } catch (_) { /* no haul */ }
  let player = 'none'
  try {
    player = deliverMod.playerStatus(bot).level
  } catch (_) { /* nobody online */ }
  // Bedroom beds (jr2.2): none/one/both placed. Deferred require (the light
  // precedent — goal.js loads inside the behaviour chain). Unreadable reads
  // both: beds yields, nothing churns.
  timing?.enter('facts:beds')
  let beds = 'both'
  try {
    const bedsMod = require('./behaviours/beds')
    // Adopt-on-sight (g0z.52): claim visible whole beds at the canonical
    // cells, so a later dark read trusts the claims instead of opening a
    // spurious wool quest (rig-proven: seeded castle beds read 'both' by
    // scan while home, 'none' after a 225-block death-respawn, because the
    // beds step — the only claim writer — never ran). Only while a claim
    // is missing (steady-state: two property reads); verified ghosts still
    // retract on the next beds tick.
    try {
      const home = ctx && ctx.home
      if (home && (!home.bedA || !home.bedB)) bedsMod.adoptBeds(bot, home)
    } catch (_) { /* adopt best-effort */ }
    beds = bedsMod.bedsFact(bot, ctx && ctx.home) || 'both'
  } catch (_) { /* unreadable beds */ }
  // Ladder state (ipn.3): done/ready/want/wait from the behaviour's plan.
  // Unreadable reads done (light precedent): gear yields, nothing churns.
  timing?.enter('facts:gear')
  let gear = 'done'
  try {
    const gm = require('./behaviours/gear')
    gear = gm.menuPlan({ ironOre, ingots, diamonds, sticks, maxPlanks, logs, ironPick, ironSword, diamondPick, diamondSword, bucket, waterBucket, ironHelmet, ironChestplate, ironLeggings, ironBoots, diamondHelmet, diamondChestplate, diamondLeggings, diamondBoots, wornIronHelmet, wornIronChestplate, wornIronLeggings, wornIronBoots, wornDiamondHelmet, wornDiamondChestplate, wornDiamondLeggings, wornDiamondBoots, tablePlaced, furnaceItem, cobble, coal }, ctx).state || 'done'
  } catch (_) { /* unreadable ladder */ }
  // Castle project word (g0z.3, castle.js menuFact). Deferred require (the
  // light precedent). Unreadable reads none: castle yields, nothing churns.
  timing?.enter('facts:castle')
  let castle = 'none'
  try {
    if (ctx && ctx.castle) castle = require('./behaviours/castle').menuFact(bot, ctx, undefined, timing?.measureCastle)
  } catch (_) { /* no castle word */ }
  // qxql.92: an accepted house order yields the castle menu (binding kept) until built or a castle order.
  if (houseOrderPending(ctx)) castle = 'none'
  // The watchdog runs before decide. Reuse the last project-specific verdict
  // instead of rescanning every placement and access route for its menu.
  if (ctx?.castle?.fleetProject || ctx?.fleetPrepBlocked) {
    ctx.fleetPrepBlocked = ctx.castle?.fleetProject && ctx.castle.phase === 'prep' && castle === 'blocked' &&
      ctx.castleWord?.word === 'blocked' && !ctx.castleWord.kind ? ctx.castle : null
  }
  // Body state joins the facts so the model sees danger the FSM ignores.
  timing?.enter('facts:body')
  let health = 20
  try {
    const hp = bot && typeof bot.health === 'number' ? bot.health : NaN
    health = !(hp >= 0) ? 20 : hp
  } catch (_) { /* unknown health reads full, like the stub */ }
  let food = 20
  try {
    const fd = bot && typeof bot.food === 'number' ? bot.food : NaN
    food = !(fd >= 0) ? 20 : fd
  } catch (_) { /* unknown food reads full */ }
  let rearm = false
  try { rearm = require('./behaviours/equip').pickRearmDue(bot, ctx) } catch (_) { rearm = false }
  // Order pin (vf8e.17): the plan executive's one-shot step and its count.
  // Read before pinMenu consumes the pin (decide builds facts first), then
  // kept while the executive owns the running work step — an order-only
  // skill gates its feasible on facts.pinned === '<its name>' so it runs
  // only when ordered (never on its own before rest) and stays feasible
  // past the first decide instead of getting re-picked away mid-episode.
  // The mirror (llm-orders pinArgs) tracks the pin except it survives the
  // consume — read it, never the executive (dependency cycle).
  let pinned = 'none'
  try {
    if (ctx && typeof ctx.taskPlanStep === 'string' && ctx.taskPlanStep) pinned = ctx.taskPlanStep
    else {
      const a = ctx && ctx.taskPlanArgs
      if (a && typeof a.step === 'string' && a.step) pinned = a.step
    }
  } catch (_) { pinned = 'none' }
  let pinCount = 0
  try {
    const n = ctx && ctx.taskPlanArgs ? ctx.taskPlanArgs.count : undefined
    pinCount = typeof n === 'number' && n >= 1 && n <= 64 ? Math.floor(n) : 0
  } catch (_) { /* no count */ }
  return { rearm, time, logs, planks, maxPlanks, table, door, sword, pickaxe, pickWord, cobble, sticks, coal, charcoal, torches, scaffold, home, unlit, tablePlaced, tableOwed, houseTable, inside, health, food, known, haul, player, chest, chestTodo, surplus, chestParked, ironOre, ingots, diamonds, ironPick, ironSword, diamondPick, diamondSword, bucket, waterBucket, ironHelmet, ironChestplate, ironLeggings, ironBoots, diamondHelmet, diamondChestplate, diamondLeggings, diamondBoots, wornIronHelmet, wornIronChestplate, wornIronLeggings, wornIronBoots, wornDiamondHelmet, wornDiamondChestplate, wornDiamondLeggings, wornDiamondBoots, furnaceItem, furnace, gearHandover, gear, beds, castle, pinned, pinCount }
}

// Bucket thresholds for the state text (single source; the criteria below
// match these words exactly).
function logBucket(n) {
  return n <= 0 ? 'none' : n < NEED_LOGS ? 'few' : 'enough'
}
// The plank bucket keys on the same versioned budget as the gather rule,
// so the model's 'planks are enough' criterion keeps matching the FSM on
// adopted v1 huts (revmux body-2). No home reads as a future v2 site.
function plankBucket(n, home) {
  return n <= 0 ? 'none' : n < needPlanks(home) ? 'few' : 'enough'
}
function unlitBucket(n) {
  return !(n > 0) ? 'none' : n < 5 ? 'few' : 'many'
}
// Canonical facts text: ALSO the model state (iwb lesson: the model matches
// whole-criterion similarity, so numbers go out, bucket words go in). The
// decision point fires when a bucket flips — none->few->enough — instead of
// on every picked-up log.
function goalText(facts, home) {
  const logs = logBucket(facts.logs)
  const planks = plankBucket(facts.planks, home)
  const table = facts.table > 0 ? 'yes' : 'no'
  const door = facts.door > 0 ? 'yes' : 'no'
  const health = facts.health < 6 ? 'low' : 'ok'
  const food = facts.food < 6 ? 'hungry' : 'ok'
  // Inside hides by day (atl.13): it gates only the night steps (stay/gohome
  // feasibility), but the binary in/out flip on the interior-box boundary re-fires
  // the decision point all day (prod: 50% of re-decisions are facts-changed,
  // forage<->rest every ~15-60s on inside alone). Feasibility still reads the
  // true facts.inside; only the decision text (and the model state, whose day
  // menu never offers stay/gohome) goes steady.
  const inside = facts.time === 'day' ? 'no' : facts.inside
  const unlit = unlitBucket(facts.unlit)
  const beds = facts.beds === 'none' || facts.beds === 'one' ? facts.beds : 'both'
  // Equip words (rwuu): the kit state the equip criterion matches — a
  // missing sword or pickaxe (the g0z.4 stone-castle re-decide rides on
  // the pickaxe word too), a wooden pickaxe the stone chain can upgrade,
  // or blocks below the dig-full mark. Only while the kit wants work: a
  // complete kit keeps the text byte-identical (the castle word below is
  // the precedent). The blocks word rides on the tool words: a word of its
  // own at 16 would re-decide the flagless 16->32 dig mid-step and
  // flip-flop at every 15/16 crossing (revmux 01 body-1), and at 32 it
  // would churn on every crossing where the bot sits after each refill
  // (revmux 02 core-2) — so kit-complete legs never see it at all.
  const noSword = !((facts.sword || 0) > 0)
  const noPick = !((facts.pickaxe || 0) > 0)
  const woodPick = !noPick && facts.pickWord === 'wood' && (facts.cobble || 0) >= 3
  const blocksLow = (noSword || noPick || woodPick) &&
    (facts.scaffold || 0) < require('./behaviours/equip').SCAFFOLD_FULL
  return `time=${facts.time} logs=${logs} planks=${planks} ` +
    `table=${table} door=${door} home=${facts.home} inside=${inside} unlit=${unlit} health=${health} food=${food} ` +
    `known=${facts.known} haul=${facts.haul} player=${facts.player} ` +
    `chest=${facts.chest} surplus=${facts.surplus} handover=${facts.gearHandover} gear=${facts.gear} beds=${beds}` +
    // Castle word only while a castle exists (g0z.3): castle-less text
    // stays byte-identical for the model and every pinned state string.
    (facts.castle && facts.castle !== 'none' ? ` castle=${facts.castle}` : '') +
    (noSword ? ' sword=no' : '') +
    (noPick ? ' pickaxe=no' : woodPick ? ' pickaxe=wood' : '') +
    (blocksLow ? ' blocks=low' : '')
}

// atl.4 livelock guard: a recorded step failure holds while the facts text
// is unchanged and the body stays within REFAIL_DIST of the failure point.
// New facts or relocation release the step for a fresh try. Per-step map:
// alternating failures must not release each other.
// Steps whose failure advances their own situation never hold: explore
// consumes the failed point (the next pick is a new target by
// construction), gohome/stay retry from a fresh record through door
// phases (rw4.5 owns their trouble). Holding them would deadlock the
// spiral after one river and strand the night walk. The guard bars the
// steps that would otherwise replay the failure identically.
const SELF_ADVANCING = { explore: true, gohome: true, stay: true }
// Bounded holds (g0z.4 castlefetch, idkcraft-bt8s forage): windows in budget.js.
function forageHeld(ctx) {
  try {
    const sf = ctx && ctx.stepFail && ctx.stepFail.forage
    return !!sf && typeof sf.at === 'number' && Date.now() - sf.at <= FORAGE_RETRY_MS
  } catch (_) {
    return false
  }
}
// Missing cell item (planks, or the table/door a cell wants): one family.
const MISSING_ITEM_RE = /^failed:no-(planks|table|door)$/
// Failed-build hold (idkcraft-67z3): BUILD_RETRY_MS and its why in budget.js.
const MENU_DROP_LOG_MS = 5 * 60 * 1000
const FLEET_ROUTE_RETRY_MS = 30000

function buildHeld(ctx) {
  try {
    const sf = ctx && ctx.stepFail && ctx.stepFail.build
    if (!sf || typeof sf.at !== 'number') return false
    if (Date.now() - sf.at > BUILD_RETRY_MS) return false
    if (sf.status === 'failed:no-site') {
      // A site now set voids the verdict (67z3 revmux 01): the none->site
      // text flip released it on master, and the text-blind hold must
      // match — otherwise a 'build here' rescue waits out the window.
      if (ctx && ctx.home && ctx.home.site) return false
      return (sf.n || 1) >= 2
    }
    if (MISSING_ITEM_RE.test(sf.status)) return (sf.n || 1) >= 2
    return true
  } catch (_) {
    return false
  }
}
// Cause signature (67z3): what a repeated build failure is ABOUT. A
// no-planks retry with new resources — or fewer cells left — is the
// healthy batch handoff; the same failure with the same resources and no
// cell placed is the stuck shape. no-site is homeless by definition, so
// any repeat counts. Structural verdicts key on the site (a 'build here'
// move re-arms) plus the skip count for skipped-cells (the 1h re-probe
// re-arms). Null when uncomputable: no counting then.
function buildFailSig(status, facts, ctx, bot) {
  try {
    const home = ctx && ctx.home
    if (status === 'failed:no-site') return 'site=none'
    if (MISSING_ITEM_RE.test(status)) {
      let remaining = null
      try {
        if (home && home.site && bot) {
          const skip = new Set(Array.isArray(ctx.buildSkip) ? ctx.buildSkip : [])
          const plan = buildMod.blueprintFor(home)
          let n = 0
          for (let i = 0; i < plan.length; i++) {
            if (skip.has(i)) continue
            if (!buildMod.cellDone(bot, home, plan[i])) n++
          }
          remaining = n
        }
      } catch (_) { remaining = null }
      return `planks=${facts.planks},table=${facts.table},door=${facts.door},remaining=${remaining}`
    }
    const s = home && home.site
    const site = s && typeof s.x === 'number' ? `${s.x},${s.y},${s.z}` : 'none'
    if (status === 'failed:skipped-cells') {
      const skips = Array.isArray(ctx.buildSkip) ? ctx.buildSkip.length : 0
      return `site=${site},skips=${skips}`
    }
    return `site=${site}`
  } catch (_) {
    return null
  }
}
// Done-holdable steps (h9z, revmux 01 major): ONLY steps whose every
// productive path moves the facts text, so a same-text done proves no
// effect. craft consumes its logs / flips table/door; gather crosses the
// log bucket; build flips home; light clears unlit. forage/deliver move
// real items below bucket granularity (8-drop batches, partial tosses);
// equip/gear effects are text-invisible; stockpile has its own parks; the
// self-advancing steps re-target by construction. Holding any of those
// strands real progress instead of breaking a loop.
function doneHoldable(name) {
  return name === 'craft' || name === 'build' || name === 'gather' || name === 'light'
}
// A homeless build would found a site now (neuc.35): the spawn-anchored
// site, or on v2 the wide open-sky ring around the body (build's
// skySiteNear branch) — the no-site hold used to re-check only the spawn
// site and released on v2 only when the body moved. The v2 probe is up to
// 41 siteFor scans, so it is cached on ctx for SKY_PROBE_MS.
// ponytail: a site appearing within SKY_PROBE_MS waits for the next probe.
const SKY_PROBE_MS = 5000
function siteValidNow(bot, ctx) {
  if (bot && bot.spawnPoint && siteFor(bot, bot.spawnPoint)) return true
  if (process.env.BOT_BODY !== 'baritone' || !ctx) return false
  const p = bot && bot.entity && bot.entity.position
  if (!p || typeof p.x !== 'number') return false
  const c = ctx.skySiteProbe
  if (c && Date.now() - c.at < SKY_PROBE_MS) return c.ok
  const ok = !!skySiteNear(bot, p)
  ctx.skySiteProbe = { at: Date.now(), ok }
  return ok
}
const WORK_DWELL_MS = 90000
const WORK_DWELL_EXEMPT = new Set(['rest', 'stay', 'gohome', 'shelter'])

function workBlock(step) {
  return STEP_ORDER.includes(step) && !WORK_DWELL_EXEMPT.has(step)
}

function workRetryHeld(ctx, step, now = Date.now()) {
  const failure = ctx?.stepFail?.[step]
  return now < (failure?.workRetryAt || 0) &&
    (!failure.ownerOrder || failure.ownerOrder === orderedWork(ctx)?.order)
}

function orderedWork(ctx) {
  return orderedFarmPending(ctx) ? { id: 'farmbuild', order: ctx.farmBuild } : null
}

function castleFactsKey(text) { return String(text).replace(/(^| )player=\S+/, '') }

function failHolds(ctx, name, text, bot) {
  if (Date.now() < ctx?.hostileRetryAt?.[name] &&
      (name !== 'farmbuild' || ctx.farmBuild?.built)) return true
  try {
    const sf = ctx && ctx.stepFail && ctx.stepFail[name]
    // A remote failure is a short route retry for this fleet project.
    // Inventory and cell changes must not immediately send the same walk.
    if (name === 'castle' && sf?.status === 'failed:castle-site-route') {
      if (!ctx.castle?.fleetProject || sf.fleetId !== ctx.castle.fleetId || !workRetryHeld(ctx, name)) return false
      const castle = require('./behaviours/castle')
      const dist = castle.siteDist(bot, ctx.castle)
      return dist == null || dist > castle.SITE_WALK_DIST
    }
    if (workRetryHeld(ctx, name)) return true
    if (SELF_ADVANCING[name]) return false
    if (emptyHeld(ctx, name)) return true
    // A current owner order retries on a clock. Inventory, position and
    // unrelated facts can change while recovery is making progress.
    if (sf?.ownerOrder) {
      if (orderedWork(ctx)?.order !== sf.ownerOrder) return false
      // h0lo.49: 90 s, 3, 6, then 12 min cap per repeat of the same failure.
      if (Date.now() - sf.at < WORK_DWELL_MS * 2 ** Math.min((sf.n || 1) - 1, 3)) return true
      if (!sf.status.startsWith('failed:no-effect-')) return false
    }
    // Nothing workable (failed:idle, any step): yield for IDLE_RETRY_MS
    // whatever else drifts; a change in the step's own word releases it.
    // Only new work releases it: a stock-level flip (castle stone-batch <->
    // stone-none while castlefetch hauls) names the same cells, so it holds.
    if (sf && sf.status === 'failed:idle') return Date.now() - (sf.at || 0) < IDLE_RETRY_MS && workWord(sf.text, name) === workWord(text, name)
    // A no-effect failure (missing material, e.g. bookshelf) is not keyed on the
    // facts text: an unrelated word flip released it and the step preempted a
    // running farmbuild only to fail the same way (prod bot5 light/craft
    // flip-flop). Hold it for a backoff that doubles per same-reason repeat.
    if (sf && name !== 'castlefetch' && typeof sf.status === 'string' && sf.status.startsWith('failed:no-effect-')) {
      return Date.now() - (sf.at || 0) < IDLE_RETRY_MS * 2 ** Math.min((sf.n || 1) - 1, 3)
    }
    // prkh: the fetch hold parks one kind — a hold for another kind never
    // holds this menu entry (the blocked word keeps 'blocked' while its
    // gated kind flips, so the kind — not the text — decides here).
    // revmux 02 core-1: consult the kinds map when present.
    if (name === 'castlefetch' && sf) {
      // A held kind's acquire leg is the way out of the hold, never held by it.
      try { const d = require('./behaviours/castlefetch').demand(bot, ctx); if (d && d.acquire) return false } catch (_) { /* hold below */ }
      try {
        const cw = ctx && ctx.castleWord
        const wkind = cw && typeof cw.kind === 'string' && cw.kind ? cw.kind : null
        // dlpo: a same-day parked word kind holds the menu entry past the
        // retry window; any other kind runs.
        if (wkind) {
          try {
            if (require('./behaviours/castlefetch').isParked(ctx, wkind)) return true
          } catch (_) { /* park unreadable: the time hold below decides */ }
          const kinds = sf.kinds
          if (kinds && typeof kinds === 'object') {
            const e = kinds[wkind]
            const at = typeof e === 'number' ? e : (e && e.at)
            if (!(typeof at === 'number' && Date.now() - at <= CASTLEFETCH_RETRY_MS)) return false
            // klh2: a due same-kind hop releases the menu entry — the hold
            // still parks the failed site, the kind runs at the next one.
            try {
              if (require('./behaviours/castlefetch').hopDue(bot, ctx, wkind)) return false
            } catch (_) { /* hop unreadable: the hold below decides */ }
          } else if (typeof sf.kind === 'string' && sf.kind && sf.kind !== wkind) return false
          // klh2 R1 F2: no legacy hop here — since revmux 02 core-1 every
          // kind-stamped failure carries a kinds map, and kindless records
          // never hop. The text/pos gate below still parks legacy records
          // at their site, as before.
        }
      } catch (_) { /* kind unreadable: hold stands */ }
    }
    // qxql.31b: player near/far flips every few seconds and never changes a
    // castle failure; keyed on it, the hold released/rearmed and flapped
    // castle<->rest (prod 21:46, castle=planks-batch both ways).
    const same = (t) => (name === 'castle' ? castleFactsKey(t) : t)
    if (!sf || same(sf.text) !== same(text)) return false
    // qxql.31: a build-stall retires its cells and the word turns 'clear' (a
    // cell recovery is startable) in the very text the stall failed on; holding
    // it locked out the recovery and flapped castle<->rest on every word flip.
    if (name === 'castle' && sf.status === 'failed:build-stall' && textWord(text, 'castle') === 'clear') return false
    if (!sf.pos) return true
    const bp = bot && bot.entity && bot.entity.position
    if (!bp || typeof bp.x !== 'number') return true
    if (Math.hypot(bp.x - sf.pos.x, bp.z - sf.pos.z) > REFAIL_DIST) return false
    // No-site release (idkcraft-vmzq.16): failed:no-site is a chunk
    // verdict, but the facts text carries no chunk signal — without the
    // probe the hold survives the chunks loading and the homeless bot
    // rests until some unrelated fact moves. While the failure otherwise
    // stands, re-validate: a site that wins now releases the hold for a
    // fresh try. Wet/uneven ground keeps refusing (null), so those holds
    // stand without churn.
    if (name === 'build' && sf.status === 'failed:no-site' && !(ctx && ctx.home && ctx.home.site)) {
      try {
        if (siteValidNow(bot, ctx)) return false
      } catch (_) { /* unverifiable: hold stands */ }
    }
    return true
  } catch (_) {
    return false
  }
}

function goalFsm(facts, feasibleNames) {
  const ok = new Set(Array.isArray(feasibleNames) ? feasibleNames : [])
  const t = facts && facts.time
  // Owner 2026-11-12: a feasible joke is a due joke (idle, or the 20-min busy break).
  if (ok.has('fun') && t === 'day') return 'fun'
  for (const name of STEP_ORDER) {
    if (!ok.has(name)) continue
    if (name === 'stay' && t === 'day') continue // stay holds dusk and night; day goes to work
    if (name === 'gohome' && t !== 'night' && t !== 'dusk') continue
    if (name === 'shelter' && t === 'day') continue // night-far step; at dusk only the castle night (g0z.21) makes it feasible
    // vmzq.37: a pickless castle rearms first — the legs cannot dig.
    if ((name === 'castle' || name === 'castlefetch' || name === 'gocastle') && picklessCastle(facts, [...ok])) return 'equip'
    return name
  }
  return 'rest'
}

// One question for the smart model. Short clauses on the bucket words,
// exactly like the iwb combat criteria: every longer variant regressed on
// the stand. All steps are named here so new behaviours plug in with
// one BEHAVIOURS line each (rw4.4/4.5); unregistered steps never reach ask().
const ASK_INSTRUCTIONS = 'Pick the next step: build and keep the home, or forage and deliver resources'
const STEP_CRITERIA = {
  gather: 'logs is none or few and home is not built, or home is built and beds is none or one and logs is none or few: chop trees',
  craft: 'logs is enough or planks are few or table is no or door is no: craft planks, table and door',
  build: 'planks are enough and home is site: place the house blocks',
  beds: 'beds is none or one and time is day and home is built: gather wool, craft the bedroom beds and place them',
  light: 'unlit is few or many and time is day and home is built: place torches around the house',
  castlefetch: 'castle is stone-none, planks-none, frame-none, torch-none, door-none, fence-none, chest-none or a -some word or blocked with its kind short and time is day, or castle is a -none or -some word and logs is none or few: fetch castle material from the castle chest, craft it, or dig stone and chop logs',
  castle: 'castle is clear, finish, tidy, stone-batch, planks-batch, frame-batch, torch-batch, door-batch, fence-batch or chest-batch and time is day: lay the next castle blocks',
  bank: 'castle is ordered and time is day and the pack holds castle material above its kit keep: bank the surplus in the castle chest',
  sitebed: 'time is day or dusk and the pack holds a bed while a castle is active: place the bed outside the site and set the spawn',
  equip: 'sword is no, pickaxe is no or wood, or blocks is low: craft tools and dig blocks',
  gohome: 'time is dusk or night and home is built and inside is no: go inside',
  shelter: 'time is night (or dusk at the far castle, or dusk with home not built) and inside is no: stop marching and wait where you are till dawn',
  gocastle: 'time is day and the castle site is far: walk back to the castle site on the surface so laying can resume',
  deliver: 'haul is waiting: carry it to the player',
  stockpile: 'chest is no, surplus is yes, or handover is waiting: place the home chest (or a site chest) and bank the surplus',
  gear: 'gear is ready, want, or wait: forge better tools',
  forage: 'known is near: walk to the remembered find and dig it',
  tidy: 'time is day and own temporary blocks were left behind nearby: dig them back',
  heal: 'time is day, no castle order runs, own pits or blast craters are nearby and the pack holds spare fill blocks: fill them bottom-up',
  reforest: 'leaves are near, or banked saplings with a vetted spot, and the pack has room and time is day and no castle order runs: beat nearby leaves, bank the dropped saplings, then plant them',
  farmbuild: 'time is day and the farm is ordered or undergoing repairs, or the farm is built and its field has a missing cell, a ripe crop or empty farmland with seeds (or 10 min passed), or the pen holds under 4 animals and one is in range with its food in the pack, or the pen gate is open: lay the barn, the pen fence and the watered field; then re-lay missing cells, lure animals into the pen with held food and shut its gate, harvest, replant, keep bread and store hay in the barn chest',
  farm: 'wheat is ripe, or seeds with tilled soil, or tillable soil near water, or wheat carried to sheep, and time is day and no castle order runs: till soil, water, plant seeds, harvest wheat and feed sheep',
  explore: 'known is none: walk the visited boundary',
  stay: 'inside is yes and time is dusk or night: wait inside',
  rest: 'nothing else fits: rest near home',
}

// hg8 shaping: a non-jev brain is never asked a direct [work, rest] pair.
// Laya answers rest over 7 of 9 work steps unconditionally (prod 761/761
// wrong in 7d; immune to rest rewording), while goalFsm never returns rest
// from a multi-menu (rest is last and the day-skips are infeasible then) —
// so the work step is the answer by construction. Chains (>2, rest last
// and first-yes-wins) and JEV keep the full menu. Exported for the eval
// stand so the rule has one source of truth.
function shapeGoalMenu(names, model) {
  if (model !== 'jev' && names.length === 2 && names.includes('rest')) return names.filter((n) => n !== 'rest')
  return names
}

// Model step choice with the FSM as fallback and disagreement reference,
// exactly like hybridBrain: { step, source, fsm, model }. source is
// only-option (single feasible step, or a shaped [work, rest] pair answered
// without asking — shapeGoalMenu above — model not asked), goal-fsm (no
// menuAsk or ask method: switch-off prod brain or unit tests), <brain
// source> (model answered) or fsm-fallback (model consulted and failed).
// model is the consulted brain source or null when nothing was asked.
// The prod menu ask arrives as brain.menuAsk (82zl fix, opt-in
// BOT_MENU_ASK=1) and is read solely here — retreat/recover/bring read
// brain.ask only, so they keep the FSM in prod. Manual 'brain jev|laya'
// brains carry ask() and consult as before.
// One asynchronous request per step boundary. The ticker continues to
// arbitrate survival and orders while the request is in flight.
function brainCatalogue(bot, ctx) {
  if (typeof ctx.brainOptions !== 'function') return null
  try {
    return new Map(ctx.brainOptions(bot, ctx).map((option) => [option.id, option]))
  } catch (_) { return null }
}

function finishWorkEpisode(bot, ctx, status, text) {
  const run = ctx.workEpisode
  if (!run) return
  const progress = brainCatalogue(bot, ctx)?.get(run.choice)?.progress
  require('./episodes').finishWork(ctx, stepGen(ctx), progress, status, text)
}

function noteWorkSkip(brain, ctx, why) {
  if (!ctx || typeof brain?.workChoice !== 'function') return
  const times = ctx.workSkipAt || (ctx.workSkipAt = {})
  const now = Date.now()
  if (times[why] != null && now - times[why] < 60000) return
  times[why] = now
  console.log(`brain work skip why=${why}`)
}

function workChoice(brain, ctx, bot, boundary, names, text, fsm, preferred) {
  const catalogue = brainCatalogue(bot, ctx)
  let options = names.filter((name) => {
    if (name === 'rest') return false
    const option = catalogue?.get(name)
    return catalogue ? option?.feasible && !option.held : !!STEP_CRITERIA[name]
  })
  if (options.length < 2) {
    noteWorkSkip(brain, ctx, 'no-alternatives')
    return null
  }
  const now = Date.now()
  const history = brain.workFeedback ? require('./episodes').workRates(ctx, options, now) : null
  if (history) options = options.filter((id) => !history[id].coolingDown)
  const first = options.includes(preferred) ? preferred : fsm
  const fallback = { step: options.includes(first) ? first : (options[0] || fsm), source: 'fsm-fallback', fsm, model: 'jev' }
  if (brain.workFeedback) fallback.workBy = 'fallback'
  if (options.length === 0) return fallback
  if (options.length === 1) return { ...fallback, step: options[0] }
  let request = ctx.workChoice
  if (!request || request.boundary !== boundary || request.brain !== brain) {
    if (now < (ctx.workChoiceRetryAt || 0) || (request?.pending && now < request.until)) return fallback
    request = ctx.workChoice = { boundary, brain, options, until: now + 3000, pending: true }
    const ranked = history ? options.slice().sort((a, b) => history[b].successRate - history[a].successRate) : options
    const criteria = metrics.measureDecision(bot, 'goal.criteria', () =>
      Object.fromEntries(ranked.map((name) => [name, catalogue?.get(name)?.why || STEP_CRITERIA[name] || name])))
    const inventory = {}
    try {
      for (const item of bot.inventory.items()) {
        if (typeof item?.name === 'string' && Number.isFinite(item.count)) {
          inventory[item.name] = (inventory[item.name] || 0) + item.count
        }
      }
    } catch (_) { /* use the facts if inventory is unreadable */ }
    const state = { facts: text, inventory, outcomes: (ctx.stepOutcomes || []).slice() }
    const castle = castlePlanningEvidence(bot, ctx)
    if (castle) state.castle = castle
    if (catalogue) state.blocks = ranked.map((id) => {
      const option = catalogue.get(id)
      return { id, cost: option.cost ?? null, progress: option.progress ?? null }
    })
    if (history) state.history = history
    if (options.includes(preferred)) state.previousPlan = preferred
    Promise.resolve().then(() => brain.workChoice({
      state, criteria,
      instructions: 'Select the next executable action that advances the current work. Prefer measured progress and use block success estimates and recent outcomes to avoid repeating an approach that just failed in similar circumstances.',
    })).then(
      (answer) => {
        request.pending = false
        if (Date.now() <= request.until) request.answer = answer
      },
      () => { request.pending = false },
    )
  }
  if (request.pending && now < request.until) return { step: null, source: 'jev-work-pending', fsm, model: 'jev' }
  const answer = request.answer
  if (request.options.includes(answer?.step) && options.includes(answer.step) && (answer.confidence == null || answer.confidence >= 0.5)) {
    const choice = { step: answer.step, source: 'jev-work', fsm, model: 'jev' }
    if (brain.workFeedback) {
      choice.workBy = 'jev'
      choice.confidence = answer.confidence
    }
    return choice
  }
  ctx.workChoiceRetryAt = now + 15000
  return fallback
}

async function chooseStep(brain, facts, feasible, home, extra, ctx = null, bot = extra?.bot) {
  const names = STEP_ORDER.filter((n) => feasible.includes(n))
  const text = goalText(facts, home)
  const fsm = goalFsm(facts, names)
  const skip = (step, why) => {
    noteWorkSkip(brain, ctx, why === 'only-option' ? extra?.hardPin || why : why)
    return { step, source: why, fsm, model: null }
  }
  // Deadlock escalation (idkcraft-u19u phase C): the work-mode twin of the
  // task-executive watchdog, owned by task.js (goal.js never requires the
  // task layer, oqul.1). Observes every re-decide — rest-only menus
  // included — fires ONE plan() on a proven stall, consumes or FSM-falls
  // back. Null runs the existing path byte-identical.
  if (extra && typeof extra.deadlock === 'function') {
    const deadlock = extra.deadlock(brain, facts, feasible, home, extra, fsm)
    if (deadlock) {
      noteWorkSkip(brain, ctx, 'deadlock-rule')
      return deadlock
    }
  }
  if (names.length <= 1) return skip(names[0] || 'rest', 'only-option')
  // bhz2: the night safety steps are a rule, not a preference — the model never overrides them.
  // xhqv: shelter too — a latched gohome hands the night to shelter, and a
  // model re-pick to a day step would undo the latch.
  if (fsm === 'stay' || fsm === 'gohome' || fsm === 'shelter') return skip(fsm, 'night-rule')
  // Owner order rule (prod 2026-11-19 bot2: 'build farm' lost to the castle-rule tidy):
  // a standing owner order for a step outranks the castle and fun rules while it is feasible.
  const order = orderedWork(ctx)
  if (order && names.includes(order.id)) return skip(order.id, 'order-rule')
  if (fsm === 'fun') return skip(fsm, 'fun-rule')
  // Castle rule (vmzq.19 R2, major 2, the night-rule precedent): a runnable
  // castle normally leads — run3's laya picked equip then
  // beds over a feasible castle and walked 500 blocks home. The model is
  // consulted for a soft plan or recovery from a held owner farm as well.
  // vmzq.37: the pickless rearm (goalFsm) rides the same rule.
  // vmzq.50: the return-to-site walk rides it too — displaced, the model
  // must not wander to forage/explore instead of walking back.
  const recoveryChoice = extra?.workBoundary && (extra.preferred || extra.orderRecovery)
  if ((!recoveryChoice && (fsm === 'castle' || fsm === 'castlefetch')) || fsm === 'gocastle' || fsm === 'sitebed' || (fsm === 'equip' && picklessCastle(facts, names))) return skip(fsm, 'castle-rule')
  if (ctx && facts.time === 'day' && extra?.workBoundary && typeof brain?.workChoice === 'function') {
    const choice = workChoice(brain, ctx, extra.bot, extra.workBoundary, names, text, fsm, extra.preferred)
    if (choice) return choice
  }
  if (extra?.preferred && names.includes(extra.preferred)) return skip(extra.preferred, 'task-plan')
  if (!extra?.workBoundary) noteWorkSkip(brain, ctx, facts.time === 'day' ? 'running-step' : 'night-rule')
  // Strategic choice (idkcraft-u19u phase 2): the multi-option day
  // work-menu branch goes through the task-owned strategic chooser (wired
  // via ctx by taskTick — goal.js never requires the task layer, oqul.1).
  // A null return means no strategic context (or no option table) — the
  // phase-1 ask plug below runs.
  // (Rules above stay first: a plan-only brain with no ask() still takes
  // the night/castle rule, never the goal-fsm fallthrough below.)
  if (extra && typeof extra.choose === 'function') {
    const strategic = extra.choose(brain, facts, feasible, home, extra, fsm)
    if (strategic) return strategic
  }
  if (!brain || (typeof brain.menuAsk !== 'function' && typeof brain.ask !== 'function')) return { step: fsm, source: 'goal-fsm', fsm, model: null }
  const model = (brain.source || brain.name || 'model')
  const askNames = metrics.measureDecision(bot, 'goal.candidates', () => shapeGoalMenu(names, model))
  if (askNames.length <= 1) return { step: askNames[0] || 'rest', source: 'only-option', fsm, model: null }
  const criteria = metrics.measureDecision(bot, 'goal.criteria', () => {
    const entries = {}
    for (const n of askNames) entries[n] = STEP_CRITERIA[n]
    return entries
  })
  const fail = (reason) => {
    metrics.escalation.inc({ from: model, to: 'fsm', reason })
    return { step: fsm, source: 'fsm-fallback', fsm, model }
  }
  const askFn = typeof brain.menuAsk === 'function' ? brain.menuAsk : brain.ask
  try {
    let label
    const endAsk = metrics.startDecisionWait(bot, 'goal.ask')
    try {
      label = await askFn.call(brain, { state: text, instructions: ASK_INSTRUCTIONS, criteria, situation: text })
    } finally { endAsk?.() }
    if (!askNames.includes(label)) return fail('invalid')
    if (label !== fsm) {
      metrics.goalDisagreements.inc({ model: label, fsm })
      console.error(`goal disagree source=${model} model=${label} fsm=${fsm} menu=${names.join(',')} facts=${text}`)
    }
    return { step: label, source: model, fsm, model }
  } catch (err) {
    const msg = String((err && err.message) || err)
    const reason = (err && err.name === 'TimeoutError') ? 'timeout'
      : msg.startsWith('jev missing') ? 'invalid'
      : 'error'
    return fail(reason)
  }
}

// Rest reasons (idkcraft-atl.7): words only, no new logic. When rest is
// chosen, restWhy phrases every infeasible non-rest step from the grounds
// decide() already used: failHolds plus the facts behind each feasible()
// rule (re-checked first, so phrasing can never drift from the rule).
// Feasible steps the choice passed over are marked ready — under the FSM
// that never happens (priority order), so a ready marker always means the
// model declined it. Unregistered steps are marked off; a parallel step
// the switch does not know (atl.6) falls back to 'not feasible'. The
// 'model choice' line below is unreachable-but-safe (STEP_ORDER always
// holds other steps).

function stepWhy(name, facts, bot, ctx, text) {
  // dlpo: a same-day parked castlefetch kind names its park, not the hold.
  try {
    if (name === 'castlefetch' && facts && typeof facts.castle === 'string') {
      const w = facts.castle
      const kind = w === 'blocked'
        ? (ctx && ctx.castleWord && ctx.castleWord.kind)
        : (/-((none|some|batch))$/.test(w) ? w.slice(0, w.lastIndexOf('-')) : null)
      if (kind && require('./behaviours/castlefetch').isParked(ctx, kind)) return `castlefetch: ${kind} parked for the day`
    }
  } catch (_) { /* park unreadable: the hold below decides */ }
  try {
    if (failHolds(ctx, name, text, bot)) {
      try {
        const st = ctx && ctx.stepFail && ctx.stepFail[name] && ctx.stepFail[name].status
        if (st === 'done') return `${name} holds after an unchanged done`
      } catch (_) { /* fall through to the failure line */ }
      return `${name} holds after failure`
    }
  } catch (_) { /* wording best-effort */ }
  if (name === 'gather') {
    // Shared hold (gyw twin of the feasible gate): same final, same log
    // count, body still at the failure point.
    try {
      if (gatherFailedHolds(ctx && ctx.gather, facts.logs, bot)) {
        return 'gather holds after failure'
      }
    } catch (_) { /* fall through to facts */ }
  }
  let feasible = false
  try {
    feasible = !!(MENU[name] && MENU[name].feasible(facts, bot, ctx))
  } catch (_) {
    return `${name}: not feasible`
  }
  if (feasible) return null
  switch (name) {
    case 'stay':
      if (facts.time === 'day') return 'stay: daytime'
      if (facts.home !== 'built') return 'stay: home not built'
      return 'stay: not inside'
    case 'gohome':
      if (facts.time !== 'dusk' && facts.time !== 'night') return 'gohome: daytime'
      if (facts.home !== 'built') return 'gohome: home not built'
      if (facts.inside !== 'no') return 'gohome: already inside'
      if (gohomeLatched(ctx, bot)) return 'gohome: failed at the same spot tonight'
      // vd93: at dusk the vetoes fire only past knock-off range (the march
      // could not arrive), otherwise the knock-off beats the castle — so
      // at night, or at an out-of-range dusk, the reason reads shelter.
      if ((facts.time === 'night' || !duskKnockoff(bot, ctx)) && castleNight(bot, ctx)) return 'gohome: sheltering at the castle'
      if ((facts.time === 'night' || !duskKnockoff(bot, ctx)) && castleSiteNight(bot, ctx)) return 'gohome: sheltering at the castle'
      return 'gohome: too far to walk at night'
    case 'shelter':
      if (facts.time === 'day') return 'shelter: daytime'
      if (duskClimbOut(facts, bot, ctx)) return 'shelter: climbing out before sheltering'
      if (facts.inside !== 'no') return 'shelter: already inside'
      if (facts.time === 'dusk') return 'shelter: dusk marches home'
      if (castleBandHome(bot, ctx)) return 'shelter: not by the castle, going in'
      return 'shelter: home is close'
    case 'gocastle':
      if (!ctx || !ctx.castle || !ctx.castle.site || ctx.castle.parked || (ctx.castle.phase === 'complete' && !tidyDue(ctx.castle))) return 'gocastle: no active castle'
      if (facts.time !== 'day' && facts.time !== 'dusk') return 'gocastle: daytime job'
      if (!displacedFromCastle(bot, ctx)) return 'gocastle: already at the site'
      if (lowHpGated(bot, facts, ctx, true) && threatNear(bot)) return 'gocastle: too hurt to travel (low health, no food, hostile near)'
      return 'gocastle: dusk shelters' // dusk on the surface (the climb leg is the only dusk run)
    case 'craft':
      if (houseChainVetoed(ctx) && !kitCraftGo(facts, bot, ctx)) return 'craft: castle comes first'
      if (facts.table === 0 && facts.tableOwed) return `craft: need 4 planks for the house table, have ${facts.maxPlanks}`
      if ((facts.table > 0 || facts.tablePlaced || facts.houseTable) && facts.door > 0) return 'craft: nothing to craft'
      if (facts.door === 0 && facts.tablePlaced && buildMod.houseDoorOwed(bot, ctx?.home, ctx?.buildSkip)) return `craft: need 6 planks for the door, have ${facts.maxPlanks}`
      if (facts.table === 0 && !facts.tablePlaced) return `craft: need 4 planks for the table, have ${facts.maxPlanks}`
      if (facts.logs >= NEED_LOGS && woodCapped(bot, ctx)) return 'craft: wood store full, banking the surplus'
      return `craft: need ${NEED_LOGS} logs, have ${facts.logs}`
    case 'equip': {
      // Mirrors MENU.equip.feasible branch for branch (atl.6): tools first,
      // scaffold blocks only once geared, the house-table yield last (h9z).
      // x15: a due stone upgrade is an unfinished kit, not 'kit complete'.
      try { if (require('./behaviours/equip').equipLatched(ctx, bot)) return 'equip: same failure again today' } catch (_) { /* wording best-effort */ }
      const upgrade = equipUpgradeDue(bot, ctx)
      if ((facts.sword || 0) > 0 && (facts.pickaxe || 0) > 0 && !upgrade) return 'equip: kit complete'
      if (!upgrade && !equipWant(facts)) return 'equip: no materials'
      if ((facts.table || 0) <= 0 && !facts.tablePlaced && !facts.houseTable) return 'equip: no table'
      try {
        if ((facts.table || 0) > 0 && tableYieldToBuild(facts, bot, ctx)) return 'equip: waiting for the house table'
      } catch (_) { /* wording best-effort: fall through to the table line */ }
      return 'equip: no table'
    }
    case 'build': {
      if (buildHeld(ctx)) return 'build holds after failure'
      if (castleFirst(ctx, 'build') || castleParkLeash(ctx)) return 'build: castle comes first'
      if (ctx && ctx.home && ctx.home.parked) return 'build: house parked'
      if (nightHurt(facts)) return 'build: hurt at night, waiting for dawn'
      // Facts-level wording; the exact remainder gate lives in the rule.
      // Item gates run first (the rule yields on a missing item first),
      // on the next cell only (xoj) — a missing door for a later cell is
      // not the reason when the table or the planks are up.
      if (facts.home === 'built') return 'build: home built'
      let kind = null
      try {
        const home = ctx && ctx.home
        if (home && home.site) {
          const ni = buildMod.nextCellIdx(bot, home, ctx.buildSkip, ctx) // build's own pick (6x7.21)
          // Unloaded next cell (45j): only the plank batch gates, as in feasible.
          if (ni >= 0) kind = buildMod.cellLoaded(bot, home, buildMod.blueprintFor(home)[ni]) ? buildMod.blueprintFor(home)[ni].kind : 'unloaded'
          else if (!buildMod.isComplete(bot, home)) kind = 'holes'
        }
      } catch (_) { kind = null }
      // neuc.42: only given-up cells left — no item is the reason.
      if (kind === 'holes') return 'build: only skipped cells left'
      if ((kind === 'table' && facts.table === 0) || (kind === 'door' && facts.door === 0) ||
        (kind == null && (facts.table === 0 || facts.door === 0))) return 'build: need table/door item'
      if (facts.planks < Math.min(PLANK_COUNT, 16)) return `build: need ${Math.min(PLANK_COUNT, 16)} planks, have ${facts.planks}`
      return 'build: nothing left to build'
    }
    case 'beds':
      if ((castleFirst(ctx, 'beds') && !castleBedOwed(bot, ctx)) || castleParkLeash(ctx)) return 'beds: castle comes first'
      if (facts.time !== 'day') return 'beds: daytime job'
      if (facts.home !== 'built') return 'beds: house not built yet'
      if (facts.beds !== 'none' && facts.beds !== 'one') return 'beds: both beds are in'
      try {
        const held = require('./behaviours/beds').placeHeld(ctx, bot)
        if (held) return held.latched ? 'beds: bed unreachable, latched until the home changes' : `beds: bed unreachable, retry in ${Math.ceil(held.left / 1000)}s`
      } catch (_) { /* wording best-effort */ }
      try { if (require('./behaviours/beds').sheepLatched(ctx, bot)) return 'beds: sheep hunt latched' } catch (_) { /* wording best-effort */ }
      return 'beds: not feasible'
    case 'light': {
      if (facts.time !== 'day') return 'light: daytime job'
      if (homeLegVetoed(bot, ctx, 'light')) return 'light: castle comes first'
      const home = ctx && ctx.home
      if (!home || !home.site) return 'light: no home site'
      if (facts.home !== 'built') return 'light: home not built'
      if (!(facts.unlit > 0)) return 'light: yard lit'
      // Torches on hand with a dark yard is feasible (null above), so only
      // the fuel branches remain.
      let spendable = 0
      try { spendable = require('./behaviours/light').spendableFuel((facts.coal || 0) - (facts.charcoal || 0), facts.charcoal) } catch (_) { /* reads no fuel */ }
      if (spendable <= 0) return ctx && ctx.home && ctx.home.furnace ? 'light: no fuel, too little wood for charcoal' : 'light: no fuel and no furnace for charcoal'
      return 'light: no sticks or wood'
    }
    case 'castle': {
      const w = facts.castle || 'none'
      if (w === 'none') return 'castle: no castle ordered'
      if (w === 'parked') return 'castle: parked'
      if (w === 'done') return 'castle: complete'
      if (facts.time !== 'day') return 'castle: daytime job'
      if (lowHpGated(bot, facts, ctx)) return 'castle: eating first (low health, no food)'
      if (w === 'blocked') return 'castle: next cell blocked, retrying later'
      const kind = w.slice(0, w.lastIndexOf('-'))
      if (w.endsWith('-none')) return `castle: need ${kind}`
      return `castle: need a batch of ${kind}`
    }
    case 'castlefetch': {
      const w = facts.castle || 'none'
      if (facts.time !== 'day') return 'castlefetch: daytime job'
      if (lowHpGated(bot, facts, ctx)) return 'castlefetch: eating first (low health, no food)'
      // Blocked (g0z.23): the gated kind, like the gate above.
      let kind = null
      if (w === 'blocked') {
        kind = ctx && ctx.castleWord && ctx.castleWord.kind
        if (!kind) return 'castlefetch: no material owed'
        try { if (!(kind in require('./behaviours/castlefetch').FETCH)) return 'castlefetch: no material owed' } catch (_) { return 'castlefetch: no material owed' }
      } else {
        if (!/-(none|some|batch)$/.test(w)) return 'castlefetch: no material owed'
        kind = w.slice(0, w.lastIndexOf('-'))
      }
      // prkh: name the parked kind — the honest gap in the rest line while
      // the quarry is dead (a fence relay still reads 'ready' above).
      // (dlpo parks return earlier, at the top of stepWhy.)
      try {
        const cf = require('./behaviours/castlefetch')
        if (kind && cf.holdFor(bot, ctx, kind)) {
          const st = ctx && ctx.stepFail && ctx.stepFail.castlefetch && ctx.stepFail.castlefetch.status
          return `castlefetch: ${kind} fetch held${st ? ` (${st})` : ''}`
        }
      } catch (_) { /* hold unreadable: the lines below decide */ }
      if (needsDigNoPick(kind, facts, bot)) return 'castlefetch: no pickaxe'
      if (castleFetchWhy(facts, bot, ctx) === 'complete castle, no fetch target') return 'castlefetch: complete castle, no fetch target'
      return 'castlefetch: batch on hand'
    }
    case 'bank': {
      if (!facts || facts.pinned !== 'bank') return 'bank: waiting for the plan pin'
      if (facts.time !== 'day') return 'bank: daytime job'
      if (lowHpGated(bot, facts, ctx)) return 'bank: eating first (low health, no food)'
      if (!ctx || !ctx.castle || !ctx.castle.site || facts.castle === 'none' || facts.castle === 'parked') return 'bank: no castle ordered'
      try {
        if (!require('./behaviours/castlefetch').castleChest(bot, ctx && ctx.castle)) return 'bank: no castle chest'
      } catch (_) { return 'bank: no castle chest' }
      return 'bank: nothing above the kit keep'
    }
    case 'gather':
      if (nightHurt(facts)) return 'gather: hurt at night, waiting for dawn'
      if (facts.home === 'built') return 'gather: stock full'
      return 'gather: load full'
    case 'deliver':
      if (facts.haul !== 'waiting') return 'deliver: nothing waiting'
      return 'deliver: nobody to deliver to'
    case 'stockpile': {
      // Site reasons only when home is out of the picture (unbuilt): a
      // built home keeps its leash wording (vmzq.19), the site fallback
      // having already lost in feasible.
      try {
        if (facts.home !== 'built' && stockpileMod.siteMode(bot, ctx)) {
          if (facts.haul === 'waiting' && facts.player !== 'none') return 'stockpile: haul waits for its player'
          try {
            if (stockpileMod.siteParked(bot, ctx)) return 'stockpile: site chest full'
          } catch (_) { /* wording best-effort */ }
          const adopted = !!(ctx && ctx.castle && ctx.castle.siteChest) || !!stockpileMod.castleBankAt(bot, ctx) // g0z.27 castle bank
          if (!adopted) return 'stockpile: no site chest to adopt, nothing to place it with'
          return 'stockpile: nothing to bank'
        }
      } catch (_) { /* wording best-effort: home below */ }
      if (facts.home !== 'built') return 'stockpile: house not built yet'
      if (homeLegVetoed(bot, ctx, 'stockpile')) return 'stockpile: castle comes first'
      if (facts.haul === 'waiting' && facts.player !== 'none') return 'stockpile: haul waits for its player'
      if (facts.chestParked) {
        // A blocked lid seals like a full chest but must not read as one.
        try {
          if (ctx && (ctx.chestErrorAt || 0) > (ctx.chestFullAt || 0)) return 'stockpile: chest would not open'
        } catch (_) { /* wording best-effort */ }
        return 'stockpile: chest full'
      }
      if (facts.chest === 'no') return 'stockpile: no chest to adopt, nothing to place it with'
      return 'stockpile: nothing to bank'
    }
    case 'gear': {
      if (facts.home !== 'built') return 'gear: house not built yet'
      if (homeLegVetoed(bot, ctx, 'gear')) return 'gear: castle comes first'
      let plan = null
      try {
        plan = require('./behaviours/gear').menuPlan(facts, ctx)
      } catch (_) {
        return 'gear: not feasible'
      }
      if (!plan || plan.state === 'done') return 'gear: ladder complete'
      if (plan.state === 'hand') return `gear: handing over ${plan.name || 'finished goods'}`
      if (plan.state === 'ready') return 'gear: ready'
      return `gear: ${plan.line || plan.key}`
    }
    case 'forage':
      if (nightHurt(facts)) return 'forage: hurt at night, waiting for dawn'
      if (castleBlocked(facts)) return 'forage: castle blocked, waiting at the site'
      if (facts.known !== 'near') return 'forage: nothing known nearby'
      return 'forage: known find unreachable'
    case 'reforest': {
      if (castleFirst(ctx, 'reforest')) return 'reforest: castle comes first'
      if (nightHurt(facts)) return 'reforest: hurt at night, waiting for dawn'
      if (facts.time !== 'day') return 'reforest: waiting for daylight'
      let full = false
      try {
        full = !!require('./behaviours/stockpile').packFull(bot, ctx)
      } catch (_) {
        full = false
      }
      if (full) return 'reforest: pack is full'
      return 'reforest: no leaves nearby'
    }
    case 'heal':
      try { return require('./behaviours/heal').healWhy(facts, bot, ctx) || 'heal: not feasible' } catch (_) { return 'heal: not feasible' }
    case 'explore':
      if (facts.home === 'built' && taskParked(ctx)) return 'explore: parked, staying near home'
      if (facts.home !== 'built') return 'explore: gather not out yet'
      if (castleBlocked(facts)) return 'explore: castle blocked, waiting at the site'
      return 'explore: nowhere new to go'
    default:
      return `${name}: not feasible`
  }
}

function restWhy(facts, bot, ctx, names, upto) {
  const ok = new Set(Array.isArray(names) ? names : [])
  let text = ''
  try {
    text = goalText(facts, ctx && ctx.home)
  } catch (_) { /* wording best-effort */ }
  const out = []
  // upto (gwvg): status() passes the current step so only the
  // higher-priority steps it skipped are phrased; rest (last) and an
  // omitted upto iterate everything, byte-identical to before.
  for (const n of STEP_ORDER) {
    if (n === 'rest') continue
    if (upto && n === upto) break
    // No castle ordered: no castle reason (the rest line stays as it was).
    if ((n === 'castle' || n === 'castlefetch' || n === 'bank') && (!facts || !facts.castle || facts.castle === 'none')) continue
    let on = false
    try {
      on = registered(n)
    } catch (_) {
      on = false
    }
    if (!on) {
      out.push(`${n}: off`)
      continue
    }
    if (ok.has(n)) {
      out.push(`${n}: ready`)
      continue
    }
    let w = null
    try {
      w = stepWhy(n, facts, bot, ctx, text)
    } catch (_) {
      w = null
    }
    out.push(w || `${n}: not feasible`)
  }
  if (out.length === 0) return 'model choice'
  return out.join(', ')
}

// Registration gate: a step runs only while its behaviour is plugged into
// BEHAVIOURS (later beads join with one require line each). Deferred require:
// goal.js loads before behaviours/index.js finishes (the behaviours require
// goal), so the table is read at decide()
// time, never at load time.
function registered(name) {
  try {
    const table = require('./behaviours/index').BEHAVIOURS
    return !!table && typeof table[name] === 'function'
  } catch (_) {
    return false
  }
}

// Re-decide forces (idkcraft-vmzq.62, vmzq.4): every reason decide()
// re-picks a running step besides start/step-done/step-failed, in one list.
// kind 'gate': evaluated every tick at its existing site, in the existing
// order (fetch-retry, build-retry and site-retry retire or void their hold
// as they fire, and gate-opened writes its edge latch). kind 'word': a
// facts-text word whose flip since the pick re-decides on its own. Every
// other text move re-decides only through the commitment rule in decide()
// (the running step left the menu, or the FSM answer moved). Kept outside
// (vmzq.4 Codex objection 2, they protect multi-tick operations, not text
// diffs): the in-flight craft holds, the rw4.5 night/door stickiness, the
// retreat latch; and the vmzq.5/.21/.50 pins, which name themselves in why=.
// fires(prev, facts, ctx, status, bot, text).
const workWord = (text, key) => { const w = textWord(text, key); return w && w.replace(/-(none|some|batch)$/, '') }
function textWord(text, key) {
  const m = typeof text === 'string' ? text.match(new RegExp(`(?:^| )${key}=(\\S+)`)) : null
  return m ? m[1] : null
}
const wordFlipped = (keys) => (prev, facts, ctx, status, bot, text) =>
  !!ctx && typeof ctx.goalText === 'string' && keys.some((k) => textWord(ctx.goalText, k) !== textWord(text, k))
// Fetch-leg commitment (idkcraft-qxql.1): a running stone/planks castlefetch
// leg owns the body until it ends itself (haul reached, LEG_MAX_MS yield,
// pack full, failure). The castle word flips to <kind>-batch at BATCH=16, so
// without this a 78-stone leg was cut at 16 and re-walked to the quarry
// (castle90: 55 of 76 legs cut). Safety words (time/health/food) and kit
// still cut it.
const fetchLegCommitted = (prev, ctx, status) => prev === 'castlefetch' && status === 'running' &&
  !!ctx && !!ctx.castleFetch && (ctx.castleFetch.kind === 'stone' || ctx.castleFetch.kind === 'planks')
const FORCES = [
  // A chain-owned step (retreat/pillar, index.js sets ctx.step outside
  // decide) is never held: it re-decides into a goal step.
  { name: 'chain', bead: 'idkcraft-1tj', kind: 'gate', fires: (prev, facts, ctx) => !!(ctx && ctx.retreat && ctx.retreat.action === prev) },
  // Bounded castlefetch hold: an expired hold retires and forces one pick.
  {
    name: 'fetch-retry', bead: 'idkcraft-g0z.4', kind: 'gate',
    fires: (prev, facts, ctx) => {
      const sf = ctx && ctx.stepFail && ctx.stepFail.castlefetch
      // ihen: per-kind holds expire per kind — retire any expired kind
      // entry and fire, even while the newest stamp still stands. Before,
      // only sf.at (the newest failure) was consulted, so an older kind's
      // expiry never fired until the newest expired too. A same-day parked
      // kind stays out: the park (not the window) owns its release.
      let kindFired = false
      try {
        const kinds = sf && sf.kinds
        if (kinds && typeof kinds === 'object') {
          let park = null
          try { park = require('./behaviours/castlefetch') } catch (_) { /* park unreadable */ }
          const now = Date.now()
          let fired = false
          for (const k of Object.keys(kinds)) {
            const e = kinds[k]
            const at = typeof e === 'number' ? e : (e && e.at)
            if (!(typeof at === 'number' && now - at > CASTLEFETCH_RETRY_MS)) continue
            try { if (park && park.isParked(ctx, k)) continue } catch (_) { /* park unreadable: retire */ }
            delete kinds[k]
            fired = true
          }
          if (fired) {
            let empty = false
            try { empty = Object.keys(kinds).length === 0 } catch (_) { /* prune best-effort */ }
            // Last kind out retires the kindless hold fields with it (ihen
            // revmux 01 major): sf.at may still be fresh from a later
            // kind's failure or a success that left a stale stamp, so
            // falling through to the legacy branch would resurrect a
            // kindless hold on that kind until at expires, then fire
            // twice. An early return here would leave the text hold
            // standing one more tick (codex review) — the forced pick
            // vetoed, then a second fire.
            if (empty) {
              try {
                const keepPark = (sf.parked && typeof sf.parked === 'object' && Object.keys(sf.parked).length > 0) ||
                  (sf.counts && typeof sf.counts === 'object' && Object.keys(sf.counts).length > 0)
                if (keepPark) {
                  delete sf.at
                  delete sf.kind
                  delete sf.kinds
                  delete sf.status
                  delete sf.text
                  delete sf.pos
                  if (Object.keys(sf).length === 0) delete ctx.stepFail.castlefetch
                } else delete ctx.stepFail.castlefetch
              } catch (_) { /* retire best-effort */ }
              kindFired = true
            } else return true
          }
        }
      } catch (_) { /* kind-expiry best-effort */ }
      if (sf && typeof sf.at === 'number' && Date.now() - sf.at > CASTLEFETCH_RETRY_MS) {
        // dlpo: an expired time hold retires, but a same-day park survives
        // it — the parked kind still needs its day/bank release.
        try {
          const keepPark = (sf.parked && typeof sf.parked === 'object' && Object.keys(sf.parked).length > 0) ||
            (sf.counts && typeof sf.counts === 'object' && Object.keys(sf.counts).length > 0)
          if (keepPark) {
            delete sf.at
            delete sf.kind
            delete sf.kinds
            delete sf.status
            delete sf.text
            delete sf.pos
            if (Object.keys(sf).length === 0) delete ctx.stepFail.castlefetch
          } else delete ctx.stepFail.castlefetch
        } catch (_) { /* retire best-effort */ }
        return true
      }
      return kindFired
    },
  },
  // Low-hp gate gated->open edge: one fresh pick (writes the edge latch).
  {
    name: 'gate-opened', bead: 'idkcraft-vmzq.51', kind: 'gate',
    fires: (prev, facts, ctx, status, bot) => {
      const gatedNow = lowHpGated(bot, facts, ctx)
      const wasGated = ctx ? ctx.lowHpWasGated === true : false
      if (ctx) ctx.lowHpWasGated = gatedNow
      return wasGated && !gatedNow
    },
  },
  // Expired build hold: one-shot (retryFired), voids the text/pos key.
  {
    name: 'build-retry', bead: 'idkcraft-67z3', kind: 'gate',
    fires: (prev, facts, ctx) => {
      const sf = ctx && ctx.stepFail && ctx.stepFail.build
      if (sf && sf.status !== 'failed:no-site' && typeof sf.at === 'number' && Date.now() - sf.at > BUILD_RETRY_MS && !sf.retryFired) {
        sf.retryFired = true
        sf.text = null
        sf.pos = null
        return true
      }
      return false
    },
  },
  // No-site hold retires when a site validates now (spawn-anchored, or
  // the v2 sky ring — neuc.35).
  {
    name: 'site-retry', bead: 'idkcraft-vmzq.16', kind: 'gate',
    fires: (prev, facts, ctx, status, bot, text) => {
      const sf = ctx && ctx.stepFail && ctx.stepFail.build
      if (sf && sf.status === 'failed:no-site' && sf.text === text && !(ctx && ctx.home && ctx.home.site)) {
        let site = false
        try { site = siteValidNow(bot, ctx) } catch (_) { site = false }
        if (site) {
          delete ctx.stepFail.build
          return true
        }
      }
      return false
    },
  },
  // Night-far gohome (ipn.12): a night march still far from home — or a
  // respawn far away — hands the night to shelter, even with steady facts
  // (a keepInventory death moves no bucket). Door phases run near home, so
  // the walk-phase check never breaks a doorway.
  {
    name: 'night-far', bead: 'idkcraft-ipn.12', kind: 'gate',
    fires: (prev, facts, ctx, status, bot) => !isFinished(status) && prev === 'gohome' && !!ctx && !!ctx.gohome &&
      ctx.gohome.phase === 'walk' && facts.time === 'night' && nightFarFromHome(bot, ctx),
  },
  // Night-near shelter (ipn.12 revmux 03): the mirror — a respawn by the
  // house walks in instead of pillaring outside all night.
  {
    name: 'night-near', bead: 'idkcraft-ipn.12', kind: 'gate',
    fires: (prev, facts, ctx, status, bot) => !isFinished(status) && prev === 'shelter' && facts.time !== 'day' && !shelterFits(facts, bot, ctx),
  },
  // Orders/stop/follow handover/bring clear ctx.step outside decide
  // (resetNightStep): the next decide starts from no step with a text
  // already standing (a first boot has none).
  { name: 'order', bead: 'idkcraft-rw4.5', kind: 'word', fires: (prev, facts, ctx) => !prev && !!ctx && typeof ctx.goalText === 'string' },
  { name: 'time', bead: 'idkcraft-rw4.1', kind: 'word', fires: wordFlipped(['time']) },
  { name: 'health', bead: 'idkcraft-rw4.6', kind: 'word', fires: wordFlipped(['health']) },
  { name: 'food', bead: 'idkcraft-rw4.6', kind: 'word', fires: wordFlipped(['food']) },
  // Castle word flip (the castlefetch->castle handoff and back).
  { name: 'castle-word', bead: 'idkcraft-g0z.3', kind: 'word',
    fires: (prev, facts, ctx, status, bot, text) => !fetchLegCommitted(prev, ctx, status) && wordFlipped(['castle'])(prev, facts, ctx, status, bot, text) },
  // Kit words (sword/pickaxe/blocks mid-castle).
  { name: 'kit', bead: 'idkcraft-rwuu', kind: 'word', fires: wordFlipped(['sword', 'pickaxe', 'blocks']) },
]
const FORCE = Object.fromEntries(FORCES.map((f) => [f.name, f]))

// The step menu: feasible, registered and not held on this text.
function menuNames(facts, bot, ctx, text) {
  return metrics.measureDecision(bot, 'goal.candidates', () => readMenuNames(facts, bot, ctx, text))
}

function readMenuNames(facts, bot, ctx, text) {
  const names = Object.keys(MENU).filter((n) => {
    try {
      if (!MENU[n].feasible(facts, bot, ctx) || !registered(n)) return false
    } catch (_) {
      return false
    }
    return !failHolds(ctx, n, text, bot)
  })
  // A daytime rest-only menu with the house unbuilt is a dead end (bot5:
  // parked house, gather held, 1038/3460 ticks resting): explore for new
  // ground/resources instead, as the stranded branch does.
  try {
    if (names.length === 1 && names[0] === 'rest' && facts && facts.time === 'day' && facts.home !== 'built' &&
      !(ctx?.castle?.fleetProject && ctx.castle.phase === 'prep' && !ctx.castle.parked) &&
      (facts.player === 'none' || houseSiteActive(ctx)) && !nightHurt(facts) && registered('explore') && !failHolds(ctx, 'explore', text, bot)) names.unshift('explore')
  } catch (_) { /* fallback best-effort */ }
  // h0lo.40: a daytime rest-only menu while the castle waits on material
  // (castlefetch held/failed, prod ~2000 bot-s resting) takes a material leg.
  try {
    if (names.length === 1 && names[0] === 'rest' && materialStarved(facts, ctx) && !nightHurt(facts)) {
      // Stone: re-offer the held castlefetch (it mines from anywhere since h0lo.39), at most
      // once per MATERIAL_RETRY_MS. (Wood already has gather + the explore wood expedition.)
      const lastFetch = ctx.stepFail?.castlefetch?.at || 0
      // The 5-min fetch hold is what left rest alone; read feasibility past it (a day park still wins).
      const unheld = { ...ctx, stepFail: { ...ctx.stepFail, castlefetch: undefined } }
      if (process.env.BOT_BODY === 'baritone' && ctx.castleWord?.kind === 'stone' && registered('castlefetch') &&
        Date.now() - lastFetch >= MATERIAL_RETRY_MS && !require('./behaviours/castlefetch').isParked(ctx, 'stone') &&
        MENU.castlefetch.feasible(facts, bot, unheld)) {
        // Lift the stone hold itself, so the dispatched leg runs the stone fetch (not the held acquire route).
        const sf = ctx.stepFail.castlefetch
        if (sf?.kinds && typeof sf.kinds === 'object') delete sf.kinds.stone
        else if (sf) delete ctx.stepFail.castlefetch
        names.unshift('castlefetch')
      }
    }
  } catch (_) { /* fallback best-effort */ }
  return names
}
const MATERIAL_RETRY_MS = 30000
function materialStarved(facts, ctx) {
  if (!facts || facts.time !== 'day' || !ctx?.castle || ctx.castle.parked || ctx.castle.phase === 'complete') return false
  const w = String(facts.castle || '')
  return w === 'blocked' || /-none$/.test(w) || !!ctx.castleWord?.kind
}

// The executive revoked this work choice. Recheck its normal menu even
// when the inventory, site and daylight facts are identical to the last tick.
function releaseWorkDwell(ctx, step) {
  if (ctx.step !== step) return
  if (ctx.stepPick?.step === step) delete ctx.stepPick.workUntil
  ctx.heldText = ''
}

// Step commitment (idkcraft-vmzq.4): a running step is re-decided on a
// facts-text move only when the move matters to it — a word force from
// the table, the step left the menu (its own feasible() turned false, or
// a hold), or the FSM answer moved since the pick. With the FSM brain
// that is exactly the old facts-changed re-pick (a re-decide that keeps
// the step is a no-op); with a model it stops the re-ask flaps (beds <->
// explore, forage <-> rest) on moves that change nothing for the step.
// Known belongs to the running forage/explore leg (4dse: an animal at the
// find edge flips near/none every 1-3 s, 347 switches/h): the leg reads
// the text with its pick-time known word, so a known-only flip is no move
// at all — the leg runs to done/failed and re-picks honestly. A pick this
// rule cannot vouch for (an order/retreat moved ctx.step, a legacy ctx)
// keeps the old rule: any move re-decides. One evaluation per move: the
// last held text is the reference until the next pick (old: one re-decide
// per move). A task-plan pick the executive still owns (vf8e.17: its pin is
// on it — taskPlanStep, or the pinArgs mirror past the consume) is vouched
// too: every text move re-picked it, and each re-pick restarted the skill
// episode (fresh st + sk.reset), so an ordered multi-tick skill never
// finished. Word forces above still cut through, and anything unowned
// keeps the old rule.
function textForce(prev, facts, bot, ctx, status, text) {
  let seen = text
  if (prev === 'forage' || prev === 'explore') {
    const k = textWord(ctx.goalText, 'known')
    if (k) seen = goalText({ ...facts, known: k }, ctx.home)
  }
  const held = typeof ctx.heldText === 'string' ? ctx.heldText : ctx.goalText
  if (seen === held) return false
  // A forced retry can still have a prior castle failure on file. A player
  // crossing the visibility boundary alone must not reapply that hold.
  if (prev === 'castle' && require('./behaviours/castle').batchPending(bot, ctx) &&
      castleFactsKey(seen) === castleFactsKey(held)) return false
  const ownsPlan = ctx.stepPick?.step === prev && ctx.stepPick.source === 'task-plan' && facts.pinned === prev
  if (FORCES.some((f) => f.kind === 'word' && !(ownsPlan && ctx.llmOrder?.choose && f.name === 'castle-word') &&
      f.fires(prev, facts, ctx, status, bot, text))) return true
  // qxql.1: the FSM answer moving to castle mid-leg is the same cut.
  if (fetchLegCommitted(prev, ctx, status)) {
    ctx.heldText = seen
    return false
  }
  const pick = ctx.stepPick
  if (!pick || pick.step !== prev || typeof pick.fsm !== 'string') return true
  if (ownsPlan) {
    ctx.heldText = seen
    return false
  }
  const names = menuNames(facts, bot, ctx, text)
  if (!names.includes(prev) || goalFsm(facts, names) !== pick.fsm) return true
  // rest never finishes (rest.js roams, no done/failed): a model rest over
  // a work answer is re-asked on every move, the old rule (revmux 01).
  if (prev === 'rest' && pick.fsm !== 'rest') return true
  ctx.heldText = seen
  return false
}

// decide() blocks (idkcraft-oqul.10): the contiguous blocks of decide(),
// extracted in place and called in the original order — the order of the
// branches IS the logic (safety holds before the short paths, a finished
// commit before the next menu, the castle re-arm over plan and commit).
// Each block names what it reads and what it may write.

// Day reset. Reads facts.time/inside, ctx.inShelter; writes ctx.inShelter,
// ctx.gohomeLatch (+ the wall guard through build.guardOwnWalls).
function dayReset(bot, ctx, facts) {
  // Shelter is a night concept: a sticky gohome that finishes after sunrise
  // leaves inShelter true with no stay step to clear it, suppressing fight
  // all day (revmux 01-review loop+goal-3).
  if (ctx && facts.time === 'day') {
    // Verifier P2 on #311 (pathing, raised twice — revmux core-1 family):
    // clearing the flag while the body is still inside must arm the wall
    // guard first — the next tick may dispatch work or fight from inside,
    // and without the build-installed exclusion A* digs through our own
    // walls (the guard is only installed by build/light, never after
    // adopt). Outside (dig-in, pillar) there is nothing to guard.
    if (ctx.inShelter && facts.inside === 'yes') {
      try { buildMod.guardOwnWalls(bot, ctx) } catch (_) { /* guard best-effort */ }
    }
    ctx.inShelter = false
    ctx.gohomeLatch = null // the latch lasts one night (xhqv)
  }
}

// Low-hp gate clock. Reads the pack (lowHpNoFood), ctx.lowHpGate*; writes
// ctx.lowHpGateSince, ctx.lowHpGateLast.
function lowHpClock(bot, ctx, facts) {
  // Low-hp gate clock (idkcraft-vmzq.51): arms on the raw pack check while
  // gated, clears on food or healing — the gates above read it, probes
  // never arm it (the write lives on the decide path only). A silence past
  // LOW_HP_GAP_MS pauses the window (revmux 01 minor; 8qz6): decide runs on
  // work ticks only, so a fight/follow/pause stretch is not gated time —
  // opening on the stale stamp would skip the stand-down on the first tick
  // back (the run8 shape .49 gated against). Only work-tick time counts.
  try {
    if (ctx) {
      if (lowHpNoFood(bot, facts, false, ctx)) {
        const last = ctx.lowHpGateLast
        if (typeof ctx.lowHpGateSince !== 'number' || typeof last !== 'number') {
          ctx.lowHpGateSince = Date.now()
        } else if (Date.now() - last > LOW_HP_GAP_MS) {
          // idkcraft-8qz6: pause, not restart — keep the gated time already
          // served. Prod: each owner 'follow me' >60 s restarted the 5-min
          // window, so it never opened.
          ctx.lowHpGateSince = Date.now() - Math.max(0, last - ctx.lowHpGateSince)
        }
        ctx.lowHpGateLast = Date.now()
      } else {
        ctx.lowHpGateSince = null
        ctx.lowHpGateLast = null
        ctx.foodRecoveryChestSeen = null
      }
    }
  } catch (_) { /* clock best-effort */ }
}

// Async gear/furnace translation, for a finished gear step. Reads
// ctx.furnace; writes ctx.furnace.result, ctx.stepStatus, ctx.stepFail.gear,
// ctx.gear.saidNeed (+ chat). Returns null (no leg outcome), the decision
// to return (leg done: keep working the rung), or the translated status.
function gearOutcome(bot, ctx) {
  // Async gear/furnace translation BEFORE the hold bookkeeping (revmux
  // 02-review): the hold must record the translated status - and no hold at
  // all for a yield - or the rename is dead and its test passes without
  // this branch. The locals rewrite from the translation, so no-fuel takes
  // the done branch (which deletes the hold) and stalls record gear-named.
  let result = null
  try {
    const f = ctx && ctx.furnace
    if (f && f.settled) result = f.result || null
  } catch (_) { /* no leg outcome */ }
  if (!result) return null
  try {
    ctx.furnace.result = null
  } catch (_) { /* consume best-effort */ }
  if (result === 'done') {
    // The furnace leg finished between ticks: keep working the rung
    // without a re-decide (a facts-changed re-pick here could strand
    // the rung on an earlier step). The bookkeeping below never runs
    // for this path, so retire any stale hold explicitly instead of
    // letting it linger into a later failure.
    ctx.stepStatus = 'running'
    try { if (ctx.stepFail && typeof ctx.stepFail === 'object') delete ctx.stepFail.gear } catch (_) { /* retire best-effort */ }
    return { action: 'gear', sprint: false, source: 'goal-fsm' }
  }
  const reason = failReason(result) ?? result
  if (reason === 'no-cobble' || reason === 'no-fuel') {
    const key = reason === 'no-cobble' ? 'want-cobble' : 'want-coal'
    let line = reason === 'no-cobble' ? 'need 8 cobble for the furnace, going to dig' : 'need coal or planks, going to dig'
    // ipn.9: same honest rule as gear's sync announce (the coal
    // promise needs a diggable remembered cell); cobble keeps its
    // line — stone is not a memory resource.
    try {
      const gearMod = require('./behaviours/gear')
      line = gearMod.honestLine(bot, ctx, bot && bot.entity && bot.entity.position, key, line)
    } catch (_) { /* announce best-effort: keep the line */ }
    try {
      if (!ctx.gear || typeof ctx.gear !== 'object') ctx.gear = {}
      if (ctx.gear.saidNeed !== key) {
        ctx.gear.saidNeed = key
        bot.chat(line)
        console.log(`gear yield key=${key} line=${line}`) // ipn.15: gear's announceYield twin
      }
    } catch (_) { /* announce best-effort */ }
    stepDone(ctx) // yield: fetchers run, gear latched out
    return 'done'
  }
  stepFailed(ctx, `gear-furnace-${reason}`)
  return ctx.stepStatus
}

// Outcome bookkeeping for a finished step. Reads status, facts, ctx.goalText;
// writes ctx.stepFail (holds), the gohome fail note, ctx.stockpilePierced.
function recordOutcome(bot, ctx, facts, prev, status, finished, text) {
  if (finished && prev === 'castlefetch' && (
    (stockpileMod.capacityFailure(prev, status) && stockpileMod.acquireCapacity(ctx, ctx.castleFetchFailKind || ctx.castleWord?.kind)) ||
    (failReason(status) === 'chest-unavailable' && ctx.stepPick?.source === 'fleet-prep-supply')
  )) {
    // The inventory wait or the chest's own retry window owns this outcome.
    // Preserve the existing quarry failure record and expiry.
    ctx.castleFetchFailKind = null
    ctx.castleFetchFailSite = null
    return
  }
  if (finished && prev && failReason(status) !== null) {
    try {
      if (!ctx.stepFail || typeof ctx.stepFail !== 'object') ctx.stepFail = {}
      const old = ctx.stepFail[prev]
      const bp = bot && bot.entity && bot.entity.position
      const rec = { status, text, pos: bp ? { x: bp.x, y: bp.y, z: bp.z } : null, at: Date.now() }
      const order = orderedWork(ctx)
      const pick = ctx.stepPick
      if (order?.id === prev) rec.ownerOrder = pick?.workUntil && pick.ownerOrder ? pick.ownerOrder : order.order
      if (prev === 'castle' && status === 'failed:castle-site-route') {
        rec.fleetId = ctx.castle?.fleetId
        rec.workRetryAt = rec.at + FLEET_ROUTE_RETRY_MS
      } else if (workBlock(prev) && pick?.step === prev && pick.workUntil > rec.at) rec.workRetryAt = pick.workUntil
      // prkh: the fetch hold parks one kind — carry the failed kind the
      // behaviour stamped (castlefetchFailKind), so other kinds still run.
      // Consumed (revmux 01 core-1): an unstamped later failure must fall
      // back to the kindless hold-all, never inherit a stale kind.
      // Merged (revmux 02 core-1): holds accumulate per kind — a later
      // kind's failure or success must not erase a still-failing kind.
      if (prev === 'castlefetch') {
        try {
          const prior = (ctx.stepFail && ctx.stepFail[prev]) || {}
          const stamp = ctx.castleFetchFailKind
          if (typeof stamp === 'string' && stamp) {
            rec.kind = stamp
            // klh2: carry the leg-stamped site for world-stage failures
            // (craft/pack ends stay siteless). The window still parks the
            // kind kind-wide; the site marks the entry hop-eligible (a
            // world strategy failed, so the chest strategy may still
            // serve it). Consumed like the kind stamp (revmux 01 core-1):
            // a stale site must never leak into a later siteless failure.
            let pos = null
            try {
              const fs = ctx.castleFetchFailSite
              if (fs && fs.kind === stamp && typeof fs.x === 'number') pos = { x: fs.x, y: fs.y, z: fs.z }
            } catch (_) { /* siteless */ }
            rec.kinds = { ...((prior && prior.kinds) || {}), [stamp]: { at: Date.now(), pos } }
            if (stamp === 'stone' && status === 'failed:quarry-route-changed' && ctx.castleFetchFailSite?.quarryToken) {
              rec.kinds[stamp].quarryToken = ctx.castleFetchFailSite.quarryToken
            }
          }
          ctx.castleFetchFailKind = null
          try { ctx.castleFetchFailSite = null } catch (_) { /* consume best-effort */ }
          // dlpo: the fresh record replaces the old one — carry the
          // same-day counts/park forward (like the kinds merge above), or
          // N never accumulates across legs. Stale days sweep on read.
          try {
            if (prior.counts && typeof prior.counts === 'object') rec.counts = { ...prior.counts }
            if (prior.parked && typeof prior.parked === 'object') rec.parked = { ...prior.parked }
          } catch (_) { /* carry best-effort */ }
        } catch (_) { /* kind best-effort */ }
      }
      // Consecutive-cause counter (67z3): the failed-build hold counts
      // repeats with the same cause (new resources, a placed cell, or a
      // validated site re-arm).
      if (prev === 'build') {
        const sig = buildFailSig(status, facts, ctx, bot)
        if (sig != null) {
          rec.sig = sig
          rec.n = (old && old.status === status && old.sig === sig) ? (old.n || 1) + 1 : 1
        }
      }
      // h0lo.49: a repeating owner-order failure counts too, so its retry clock escalates.
      if (rec.n == null && (rec.ownerOrder || String(status).startsWith('failed:no-effect-'))) rec.n = old && old.status === status ? (old.n || 1) + 1 : 1
      // The arbiter wakes on workRetryAt: keep it on the escalated deadline failHolds uses.
      if (rec.ownerOrder && rec.n > 1) rec.workRetryAt = Math.max(rec.workRetryAt || 0, rec.at + WORK_DWELL_MS * 2 ** Math.min(rec.n - 1, 3))
      ctx.stepFail[prev] = rec
      // dlpo: same-day park — N fails of one kind park it for the day
      // (counts, not time). Unstamped failures stay time-held only. Only
      // complete-castle non-main kinds count (revmux 01-review core-3,
      // 02-after-fix core-2): build-phase failures keep the 5-min hold,
      // and main materials (stone/planks/stairs) keep retrying — a briefly
      // blocked quarry or a repair-stone gap must never stall the castle
      // for the date.
      const capacityOnly = process.env.BOT_BODY === 'baritone' && stockpileMod.capacityFailure(prev, status)
      if (!capacityOnly && prev === 'castlefetch' && typeof rec.kind === 'string' && rec.kind) {
        try {
          const complete = ctx && ctx.castle && ctx.castle.phase === 'complete'
          const main = rec.kind === 'stone' || rec.kind === 'planks' || rec.kind === 'stairs'
          if (complete && !main) require('./behaviours/castlefetch').noteFail(ctx, rec.kind)
        } catch (_) { /* park best-effort */ }
      }
      // h0lo.48: gohome 'done' then stay 'not-inside' (the arrival checks
      // disagree) looped all night; it counts as a gohome failure for the latch.
      // h0lo.79: the reached-goal idle yield is a re-pick nudge, not a failed march.
      // The daytime return has its own retry clock. Even a failure on the
      // last tick of daylight must leave the coming night's attempts intact.
      const dayWalk = facts.time === 'day' && pick?.step === 'gohome' && pick.source === 'survival'
      if ((prev === 'gohome' && !dayWalk && failReason(status) !== 'goal-reached-idle') || (prev === 'stay' && failReason(status) === 'not-inside')) noteGohomeFail(ctx, bot, status)
    } catch (_) { /* guard best-effort */ }
  } else if (finished && prev && status === 'done') {
    if (ctx.goalText === text && doneHoldable(prev)) {
      // Done with no visible effect holds like a failure (h9z): a step that
      // ends 'done' without moving the facts would otherwise re-pick forever
      // (prod: silent craft loop, 287 ticks, 0 failures). New facts or
      // relocation release it, same as the failure hold.
      try {
        if (!ctx.stepFail || typeof ctx.stepFail !== 'object') ctx.stepFail = {}
        const bp2 = bot && bot.entity && bot.entity.position
        ctx.stepFail[prev] = { status, text, pos: bp2 ? { x: bp2.x, y: bp2.y, z: bp2.z } : null }
      } catch (_) { /* guard best-effort */ }
    } else if (ctx.stepFail && typeof ctx.stepFail === 'object') {
      // A success retires its own hold: tomorrow's identical failure re-arms
      // from scratch instead of inheriting a stale record (round-1 major).
      // prkh (revmux 02 core-1, fixed by 03 core-1): a castlefetch success
      // retires only ITS leg kind (the done stamp — decide() re-computes
      // the word before this runs, so the fresh word must not decide).
      // Unknown done kind + a kinds map: keep the map, never erase.
      try {
        const rec = prev === 'castlefetch' ? ctx.stepFail[prev] : null
        const doneKind = ctx && typeof ctx.castleFetchDoneKind === 'string' ? ctx.castleFetchDoneKind : null
        if (ctx) ctx.castleFetchDoneKind = null
        // dlpo: stock on hand unparks the kind (obtainable again).
        if (prev === 'castlefetch' && doneKind) {
          try { require('./behaviours/castlefetch').unparkKind(ctx, doneKind, 'stock') } catch (_) { /* unpark best-effort */ }
        }
        // dlpo: a park releases on day/bank, never on an unrelated done —
        // keep the record while any parked kind or count remains.
        let parkRemains = false
        try {
          const sfNow = ctx.stepFail && ctx.stepFail[prev]
          parkRemains = !!(sfNow && ((sfNow.parked && typeof sfNow.parked === 'object' && Object.keys(sfNow.parked).length > 0) ||
            (sfNow.counts && typeof sfNow.counts === 'object' && Object.keys(sfNow.counts).length > 0)))
        } catch (_) { /* unreadable: no park */ }
        if (rec && rec.kinds && typeof rec.kinds === 'object' && doneKind) {
          delete rec.kinds[doneKind]
          if (Object.keys(rec.kinds).length === 0 && !parkRemains) delete ctx.stepFail[prev]
        } else if (!(rec && rec.kinds && typeof rec.kinds === 'object') && !parkRemains) delete ctx.stepFail[prev]
      } catch (_) { /* guard best-effort */ }
      // dlpo: a bank deposit may have restocked the chests — every parked
      // kind gets a fresh look. (Not the MENU bank step, only its outcome.)
      if (prev === 'bank') {
        try { require('./behaviours/castlefetch').unparkAll(ctx, 'bank deposit') } catch (_) { /* unpark best-effort */ }
      }
    }
  }
  // Pack-full pierce latch (vmzq.19 R4, round-3 major): a finished banking
  // trip releases — done banked, failed re-latches on the next full pick.
  if (finished && prev === 'stockpile' && ctx) {
    try { ctx.stockpilePierced = false } catch (_) { /* latch best-effort */ }
  }
}

// Night stickiness and retreat hysteresis. Reads ctx.gohome/stay phase,
// the retreat latch; writes ctx.retreatLatch, ctx.stepStatus. Returns the
// held decision, or null to fall through to the forces and the menu.
function stickyHold(bot, ctx, facts, prev, status, finished, nightFarWalk) {
  // Shelter sticks at night (revmux 01 body-2): a laya re-pick to a day
  // step would walk off the pillar and work the dark with inShelter still
  // armed (no fight, no retreat, till dawn). Day exits through the menu —
  // shelter is night-infeasible — and through the behaviour's own done.
  // Near home the hold releases too (revmux 02): a death that respawns by
  // the house must walk in (gohome/stay), not pillar outside it all night.
  // p5hk: a dawn field bed holds shelter until the bed is back in the pack
  // (the step's own bounded pickup ends it done).
  if (!finished && prev === 'shelter' && facts.time === 'day' && ctx.shelter && ctx.shelter.fieldBed) return { action: prev, sprint: false, source: 'goal-fsm' }
  if (!finished && !nightFarWalk && (prev === 'gohome' || prev === 'stay' || (prev === 'shelter' && shelterFits(facts, bot, ctx)))) {
    if (prev === 'shelter') return { action: prev, sprint: false, source: 'goal-fsm' }
    const ph = prev === 'gohome' ? ctx.gohome && ctx.gohome.phase : ctx.stay && ctx.stay.phase
    if (ph && ph !== 'done' && ph !== 'failed') return { action: prev, sprint: false, source: 'goal-fsm' }
  }
  // Retreat hysteresis (idkcraft-vmzq.49): a latched chain leg holds
  // across veto flicker — run8 15:52 re-picked castle into a 1-block
  // zombie the tick the veto dropped and died there. While the latch
  // stands the leg re-issues instead of re-deciding; a failed leg or a
  // truly clear tick (bands) clears the latch and falls through.
  if (prev === 'retreat' || prev === 'pillar' || prev === 'digin') {
    try {
      const failed = failReason(status) !== null
      const rm = require('./behaviours/retreat')
      if (failed || rm.retreatClear(bot, { bot_health: facts.health })) {
        if (ctx) ctx.retreatLatch = null
      } else if (rm.latchedAction(ctx) === prev) {
        ctx.stepStatus = 'running'
        return { action: prev, sprint: false, source: 'goal-fsm' }
      }
    } catch (_) { /* hold best-effort: the menu below decides */ }
  }
  return null
}

// Gate forces past the night ones, in their original firing order (a gate
// fire may carry its own side effects — FORCES owns those writes).
function gateForces(fires) {
  // A chain-owned step is never held: re-issuing it here
  // would bypass feasibility and the model ask (the stale hold in another
  // coat). Force a real re-decide instead; the menu never contains
  // retreat/pillar, so ownership transfers to a goal step.
  const chainOwns = fires('chain')
  // Bounded castlefetch hold (g0z.4): an expired hold retires and forces
  // one fresh pick — with the text standing, the replay paths would keep
  // the step that took over and the owner's chest restock never gets seen.
  let fetchRetry = false
  try { fetchRetry = fires('fetch-retry') } catch (_) { /* retry best-effort */ }
  // Opened low-hp gate (vmzq.51 verifier P2): the stand-down lifts on a
  // wall clock (timeout, food, healing) that the facts text may never
  // carry — food in the pack is text-invisible — so with steady facts the
  // replay paths would keep the running step and the bound would never
  // fire in exactly the no-food scenario it bounds. A gated->open edge
  // forces one fresh pick, like the retries. One-shot by construction
  // (the edge flips); closing needs no force (every re-pick re-checks
  // feasibility, and the closed gate fails it).
  let gateOpened = false
  try { gateOpened = fires('gate-opened') } catch (_) { gateOpened = false }
  // Expired build hold (67z3 verifier P2): an expired hold forces one
  // fresh pick, or steady facts keep the running step past the window.
  // The record stands with its counter (revmux 03 minor): deleting it
  // would restart the repeat at n=1 and pick twice per window, while the
  // kept counter holds the very next identical failure (n+1) — one pick
  // per window. The fire voids the text/pos key instead: a matching text
  // would let the text-keyed failHolds veto the forced pick in the menu
  // (deletion used to do that implicitly). retryFired makes the force one-shot; any later
  // verdict overwrites the record and re-arms. no-site records are
  // excluded: their steady-text retry is siteRetry's per-tick probe (a
  // forced blind retry adds no information), and the record is the
  // pending-house task identity (task.js) — deleting it at 5 min would
  // null the task and kill the 15-min L1.
  let buildRetry = false
  try { buildRetry = fires('build-retry') } catch (_) { /* retry best-effort */ }
  // No-site retry (idkcraft-vmzq.16): the fetchRetry mirror for a homeless
  // build — a failed:no-site hold retires and forces one fresh pick when a
  // site validates NOW (chunks streamed in). With the text standing, the
  // replay paths would keep the step that took over and the valid site
  // never gets seen. Gated on the failure text still standing (revmux 01
  // majors): a changed text releases through the normal hold path —
  // retiring here would preempt a forage leg past the 4dse flicker hold
  // and delete the record the pending-house stall clock reads, resetting
  // it on every bucket flip. Probe-only (67z3 revmux 01 major): retiring
  // on relocation alone re-picks build once per 32-block wander with no
  // new information — that IS the post-park loop — and deletes the repeat
  // counter with the record. A relocation that loads the spawn chunks
  // retires through the probe, the only arm that ever had news (the probe
  // is spawn-anchored, never the bot).
  let siteRetry = false
  try { siteRetry = fires('site-retry') } catch (_) { /* retry best-effort */ }
  return { chainOwns, fetchRetry, gateOpened, buildRetry, siteRetry }
}

// h0lo.4: a live wait-round pick (task.js genericConsume; a moved body's answer was
// already dropped there): no owner order, nothing progressed since the round.
function waitPickLive(bot, ctx) {
  const sp = ctx?.stallPreempt
  return !!(sp?.wait && sp.until > Date.now() && !orderedWork(ctx) && (ctx.progressMarks || 0) === sp.marks)
}

// Plan and commitment pins. Reads ctx.taskPlanStep, ctx.goal.commit;
// writes nothing.
function readPins(ctx) {
  // Stall-point plan (idkcraft-vmzq.5): a forced one-shot step from the
  // L2 planner. Forces a real re-decide past the commitment below (but
  // waits out the in-flight and stickiness holds above — never preempts
  // a craft click or a door phase).
  let planStep = null
  try {
    planStep = ctx && typeof ctx.taskPlanStep === 'string' ? ctx.taskPlanStep : null
  } catch (_) {
    planStep = null
  }
  // Watchdog commitment (idkcraft-vmzq.21): a bounded window pinning one
  // step, honoured like the one-shot force but for the whole window. The
  // cheap check only (identity + window); taskTick owns preempts/pauses.
  let commitStep = null
  let commitActive = false
  try {
    const g = ctx && ctx.goal
    const tc = g && g.commit
    if (tc && g && tc.goalId === g.id && tc.generation === g.generation && typeof tc.step === 'string' && Date.now() < tc.until) {
      commitStep = tc.step
      commitActive = true
    }
  } catch (_) {
    commitStep = null
    commitActive = false
  }
  return { planStep, commitStep, commitActive }
}

// Commit force gate. Reads facts, the menu, ctx.step; writes nothing.
function commitForceFor(bot, ctx, facts, text, commitActive, commitStep) {
  // Force gate (revmux 01 core-3): a live window forces a re-decide past
  // the commitment ONLY when the pin would apply right now — feasible +
  // registered, the safety choice from the ordinary menu not a night
  // step — and the body is not already on it. Forcing past a degraded
  // pin (or a safety win) would re-decide every tick for the whole
  // window: a brain.ask per tick plus a stepPick re-stamp each time.
  let commitForce = false
  if (commitActive && ctx.step !== commitStep) {
    try {
      const pinable = !!(MENU[commitStep] && MENU[commitStep].feasible(facts, bot, ctx) && registered(commitStep))
      if (pinable) {
        const safety = goalFsm(facts, menuNames(facts, bot, ctx, text))
        commitForce = safety !== 'stay' && safety !== 'gohome' && safety !== 'shelter'
      }
    } catch (_) {
      commitForce = false
    }
  }
  return commitForce
}

// Return-to-site force. Reads ctx.castleFetch, gocastle feasibility;
// writes nothing.
// h0lo.25: prep works at the yard edge of a large site, past GOSITE_DIST from the
// centre; during prep site-far measures from the footprint so that edge does not loop.
function nearFootprint(bot, st) {
  const p = bot.entity?.position
  if (!p || !st?.site) return false
  const { w, d } = require('./castle').siteDimensions(st.rot | 0, st.blueprintVersion)
  const dx = Math.max(st.site.x - p.x, 0, p.x - st.site.x - w), dz = Math.max(st.site.z - p.z, 0, p.z - st.site.z - d)
  return Math.hypot(dx, dz) <= GOSITE_DIST
}

function siteFarFor(bot, ctx, facts, prev, status, finished, commitStep) {
  // Return-to-site force (idkcraft-vmzq.50): a displacement moves no
  // bucket (the castle word reads the last word off-site), so without
  // the force the castle leg keeps running off-site and the walk back
  // runs the cave-diving far leg (run8). Like night-far it forces a real
  // re-decide — one tick, the menu then holds gocastle to arrival. R1: a running far-fetch leg is
  // exempt (its candidate lies past 64 by design — pre-empting it on
  // commit expiry would loop out-and-back), and a pin on the current
  // step is exempt (the force would re-decide every tick of the window
  // just to re-pick the same step). Lives here (not with the other
  // forces) for the commitStep read.
  let siteFarWalk = false
  try {
    const f = ctx && ctx.castleFetch
    const farLeg = prev === 'castlefetch' && status === 'running' &&
      !!f && ((!!f.farCandidate && typeof f.farCandidate.x === 'number') ||
        // A chest trip off the site is the leg's own destination too (owner
        // 2026-11-13: prod bot3 ping-ponged castlefetch<->gocastle every 15 s).
        (!!f.chest && !!f.chest.at) ||
        // An acquire leg mines/explores wherever the source is; the leg ends once the short is covered.
        !!f.acquire)
    siteFarWalk = !finished && (prev === 'castle' || prev === 'castlefetch') &&
      !farLeg && commitStep !== prev && !fleetPrepWaiting(bot, ctx) && !(ctx.castle?.phase === 'prep' && nearFootprint(bot, ctx.castle)) &&
      !!MENU.gocastle.feasible(facts, bot, ctx)
  } catch (_) { siteFarWalk = false }
  return siteFarWalk
}

// Menu pins for a re-decide. Reads the plan/commit pins and the castle
// re-arm; writes ctx.taskPlanStep (consumed, unless the night defers it).
// Returns the menu and which pin applied.
function pinMenu(bot, ctx, facts, names, planStep, commitActive, commitStep) {
  const menu = names
  const order = orderedWork(ctx)
  const heldOwner = order && !menu.includes(order.id) ? order.id : null
  const explicit = ctx.llmOrder?.explicit || (ctx.taskPlanArgs?.by && ctx.taskPlanArgs.by !== 'self')
  // Stall-point plan (vmzq.5): the one-shot forced re-pick — the planned
  // step as the only menu entry. Consumed on use (one-shot); applied only
  // while still feasible and registered (a stale answer degrades to the
  // normal menu, never to a broken step). failHolds is bypassed: retrying
  // a held step is the planner's job.
  // vmzq.37: a pickless castle rearm outranks a plan/commit pin like the
  // night steps do — a pinned castle leg cannot dig and wedges again.
  let rearm = false
  try { rearm = picklessCastle(facts, names) } catch (_) { rearm = false }
  // Night safety (idkcraft-vd93): the night rule owns the body from dusk
  // to home arrival — a work pin never jumps the night queue. The safety
  // choice is computed once from the ORDINARY menu for both pins (the
  // commit branch already did this; the plan branch did not, so a pending
  // plan pin stole the dusk march and its stay handoff). When safety is a
  // night step the normal menu runs (chooseStep's night rule picks it);
  // the plan pin waits — deferred, not consumed (holds never consume, and
  // the commit window persists the same way). Fight/flee still win: they
  // move ctx.step outside decide, never through a pin.
  let safety = null
  try {
    safety = goalFsm(facts, names)
  } catch (_) {
    safety = null
  }
  const nightOwns = safety === 'stay' || safety === 'gohome' || safety === 'shelter'
  let planApplied = false
  if (planStep && !nightOwns) {
    try { ctx.taskPlanStep = null } catch (_) { /* consume best-effort */ }
  }
  if (planStep && !nightOwns && !rearm) {
    let ok = false
    try {
      const selfPlan = ctx.llmOrder?.choose && !ctx.llmOrder.explicit
      ok = (planStep !== heldOwner || explicit) && (!workRetryHeld(ctx, planStep) || explicit) &&
        (!selfPlan || menu.includes(planStep)) &&
        !!(MENU[planStep] && MENU[planStep].feasible(facts, bot, ctx) && registered(planStep))
    } catch (_) {
      ok = false
    }
    if (ok) {
      names = [planStep]
      planApplied = true
    }
  }
  // Watchdog commitment (vmzq.21): pin the window's step for the whole
  // window (same-step holds included). Safety first (peer Q2): when the
  // safety choice above is a night step the normal menu runs while the
  // window pauses — the commit pins only the work choice.
  let commitApplied = false
  if (!planApplied && commitActive && !rearm) {
    if (!nightOwns) {
      let ok = false
      try {
        ok = commitStep !== heldOwner && !workRetryHeld(ctx, commitStep) && !!(MENU[commitStep] && MENU[commitStep].feasible(facts, bot, ctx) && registered(commitStep))
      } catch (_) {
        ok = false
      }
      if (ok) {
        names = [commitStep]
        commitApplied = true
      }
    }
  }
  if ((planApplied || commitApplied) && noteLoop(ctx, names[0])) {
    try { if (ctx.goal) ctx.goal.commit = null } catch (_) { /* drop best-effort */ }
    return { names: menu, planApplied: false, commitApplied: false }
  }
  return { names, planApplied, commitApplied }
}

// Force name for the step line (vmzq.62): the first gate force that
// fired, else the first word force; pure here (the gate side effects
// already ran at their sites above). Read before ctx.goalText moves.
// Writes nothing.
function forceName(bot, ctx, facts, prev, status, text, gateFired) {
  let force = null
  for (const f of FORCES) {
    let hit = false
    try { hit = f.kind === 'gate' ? !!gateFired[f.name] : !!f.fires(prev, facts, ctx, status, bot, text) } catch (_) { hit = false }
    if (hit) { force = f.name; break }
  }
  return force
}

// Apply a choice. Writes ctx.step, the step generation, the fresh-pick
// run resets (ctx.equip, gearRun, castleFetch, gosite, forage, shelter,
// gohome), ctx.stepStatus, ctx.stepPick, ctx.stockpilePierced,
// ctx.goalText, ctx.heldText.
function applyChoice(bot, ctx, facts, choice, prev, finished, why, text) {
  // Fleet cleanup can alternate between done and clear as chunks load.
  // Keep the scaffold ledger, but avoid repeating the same interrupted trip.
  if (!finished && prev === 'tidy' && choice.step === 'castle' && ctx.castle?.fleetProject) {
    ctx.tidyRetryAt = Date.now() + 2 * WORK_DWELL_MS
  }
  // Give other work a turn instead of immediately walking back into danger.
  if (!finished && choice.step === 'gohome' && choice.source === 'survival' && why === 'hostiles') {
    // Underground returns took 70–80s, outlasting the old one-minute pause.
    if (prev === 'rest' && process.env.BOT_BODY === 'baritone' &&
        ['only-option', 'jev-work', 'goal-fsm', 'fsm-fallback'].includes(ctx.stepPick?.source)) {
      ctx.restWalkRetryAt = Date.now() + 2 * WORK_DWELL_MS
    }
    if (prev === 'tidy') ctx.tidyRetryAt = Date.now() + 2 * WORK_DWELL_MS
    // A fresh JEV or FSM pick has no memory of the interrupted trip.
    const upkeep = prev === 'farmbuild' && ctx.farmBuild?.built
    if ((prev === 'explore' || prev === 'heal' || prev === 'forage' || upkeep) && ctx.stepPick?.step === prev &&
        ['jev-work', 'goal-fsm', 'fsm-fallback'].includes(ctx.stepPick.source)) {
      ctx.hostileRetryAt ??= {}
      ctx.hostileRetryAt[prev] = Date.now() + 2 * WORK_DWELL_MS
    }
  }
  if (ctx.workEpisode && (finished || choice.step !== prev || choice.workBy)) finishWorkEpisode(bot, ctx, null, text)
  // vhlb.3: the step that just ended joins the attempts ring (plan() state).
  if (prev && (choice.step !== prev || finished)) recordAttempt(ctx, prev, bot)
  if (choice.step !== prev || finished) markAttemptStart(ctx, bot)
  ctx.step = choice.step
  // oqul.7: a new step instance (another step, or a re-pick after the
  // last one finished) drops late completions of the old one's async ops.
  if (choice.step !== prev || finished) nextStepGen(ctx)
  // A fresh equip pick starts with fresh run counters (revmux round-1):
  // stall patience spent by an earlier run must not fail the new one on
  // its first tick. Station claims (claimedTable) live outside ctx.equip
  // and survive. Same-name re-picks were already reset by done/failed.
  if (choice.step === 'equip' && choice.step !== prev) ctx.equip = {}
  if (choice.step === 'gear' && choice.step !== prev) ctx.gearRun = {}
  if (choice.step === 'castlefetch' && choice.step !== prev) ctx.castleFetch = null
  if (choice.step === 'bank' && choice.step !== prev) { ctx.bank = null; ctx.bankWalk = null }
  // A fresh return leg restarts its walk (vmzq.50): stall patience spent
  // by an interrupted leg must not fail the new one on arrival day.
  if (choice.step === 'gocastle' && choice.step !== prev) ctx.gosite = null
  // A fresh forage pick restarts the hunt (4dse): a resumed stale
  // find/walk chases the old target id while explore heads elsewhere.
  // The interrupted run's partial haul banks first (sqg2), so the reset
  // drops only the stale target, never the accounting.
  if (choice.step === 'forage' && choice.step !== prev) {
    try { forageMod.bankPartial(bot, ctx) } catch (_) { /* haul best-effort */ }
    ctx.forage = null
  }
  // A fresh reforest pick restarts the beat (6p4l): a resumed stale
  // walk would chase a decayed leaf while the scan stands elsewhere.
  if (choice.step === 'reforest' && choice.step !== prev) ctx.reforest = null
  // A fresh farm pick restarts the field (idkcraft-1z1m): stale caps would
  // finish the new step done on its first tick and starve explore/rest.
  if (choice.step === 'farm' && choice.step !== prev) {
    // The meal's narrower threat radius no longer applies. Leave the crop
    // intact until the next survival check can take the worker home.
    ctx.farm = prev === 'foodRecovery' && dayReturn(bot, ctx, facts) === 'hostiles'
      ? { deferHarvest: true } : null
  }
  if (choice.step !== prev) logWorkPick(bot, ctx, choice.step)
  // A fresh shelter pick re-pillars (ipn.12): a stale pillared flag from
  // an order-interrupted night would otherwise hold on open ground. The
  // interrupted gohome walk resets too, so the next march starts from the
  // current body with a fresh stall record (and drops the walk's no-dig
  // borrow at the next lease refresh) instead of resuming stale legs.
  if (choice.step === 'shelter' && choice.step !== prev) {
    ctx.shelter = {}
    ctx.gohome = null
  }
  // h0lo.54: a shelter pillar episode left live by the morning switch froze
  // stuck detection (ctx.recovery = RECOVERING) under the next step for 20 min.
  if (prev === 'shelter' && choice.step !== prev && ctx.recovery && ctx.recovery.source === 'shelter') {
    ctx.recovery = null
    try { bot.setControlState('jump', false) } catch (_) { /* a mid-jump pillar's held key */ }
  }
  ctx.stepStatus = 'running'
  ctx.stepDecides = 0
  ctx.stepPickText = text
  // gwvg: status() reads who picked this step and why from the stamp.
  // The step rides along (01 core-2): orders and retreat move ctx.step
  // without re-stamping, and must not inherit the age/source.
  const oldPick = ctx.stepPick
  ctx.stepPick = { step: choice.step, source: choice.source, fsm: choice.fsm, why, at: Date.now() }
  // A tower departure can be the first work after spawn. Prime the shared
  // stock view before supplyTower checks it, even without a food probe.
  if (choice.step === 'castle' && choice.source === 'castle-rule' && towerCleanup(ctx)) {
    stockpileMod.refreshPeerChests(bot, ctx)
  }
  if (choice.recovery) ctx.stepPick.recovery = choice.recovery
  if (process.env.BOT_BODY === 'baritone' && workBlock(choice.step)) {
    const sameRun = !finished && oldPick?.step === choice.step && oldPick.workUntil
    ctx.stepPick.workUntil = sameRun ? oldPick.workUntil : ctx.stepPick.at + WORK_DWELL_MS
    ctx.stepPick.ownerOrder = orderedWork(ctx)?.order
  } else if (process.env.BOT_BODY === 'baritone' && choice.step === 'rest') {
    const at = ctx.stepPick.at
    // Rest is the fallback when work has cooled out of the menu. Wake on
    // the first retry deadline, even if facts change while strolling.
    const retries = Object.keys(ctx.stepFail || {})
      .filter((step) => workRetryHeld(ctx, step, at))
      .map((step) => ctx.stepFail[step].workRetryAt)
    if (retries.length > 0) {
      ctx.stepPick.workUntil = Math.min(...retries)
      ctx.stepPick.ownerOrder = orderedWork(ctx)?.order
    }
  }
  // A banking trip picked under the pierce latches for the trip (R4):
  // set on a pick only, and only stockpile's own finish releases it above. A site
  // pick is not a pierce (the site is near by definition), so only a
  // home-branch pick arms it (revmux 02-after-fix major 3).
  if (choice.step === 'stockpile') {
    try { ctx.stockpilePierced = !!homeLegVetoed(bot, ctx, 'stockpile') && !stockpileSiteBranch(facts, bot, ctx) } catch (_) { /* latch best-effort */ }
  }
  ctx.goalText = text
  ctx.heldText = null
}

// Report a choice: metrics, rest reasons, the step log line and chat.
// Writes ctx.restWhy (+ chatStep's own dedup fields).
function noteChoice(bot, ctx, facts, names, choice, prev, status, why, force, text, ms) {
  metrics.goalSteps.inc({ step: choice.step, source: choice.source })
  for (const n of Object.keys(MENU)) metrics.goalStep.set({ step: n }, n === choice.step ? 1 : 0)
  if (choice.model) metrics.goalChoiceDuration.observe({ source: choice.model }, ms / 1000)
  // atl.7: rest explains itself — reasons stored on every rest choice
  // (even repeats, so status stays fresh), chatted only on a step change.
  if (choice.step === 'rest') {
    try {
      ctx.restWhy = restWhy(facts, bot, ctx, names)
    } catch (_) {
      ctx.restWhy = 'unknown'
    }
    // Daytime rest is a bug unless nothing truly fits: name every dropped step (rate-limited).
    if (facts && facts.time === 'day' && Date.now() - (ctx.menuDropAt || 0) >= MENU_DROP_LOG_MS) {
      ctx.menuDropAt = Date.now()
      for (const n of STEP_ORDER) {
        if (n === 'rest' || names.includes(n)) continue
        let w = null
        try { w = registered(n) ? stepWhy(n, facts, bot, ctx, text) : 'off' } catch (_) { w = null }
        console.log(`menu drop step=${n} why=${String(w || 'not feasible').replace(/\s+/g, '_')}`)
      }
      console.log(`goal rest-day WARN menu=${names.join(',')} facts=${text}`)
    }
  } else if (choice.step !== prev) {
    ctx.restWhy = null
  }
  // An order that landed mid-await ('stop' parks, 'follow me' switches
  // work off) discards the step the tick then drops: announcing it would
  // lie, so only an actually-working bot chats. !== false keeps unit-test
  // {} ctx objects (work undefined) chatting.
  if (choice.step !== prev && !ctx.paused && ctx.work !== false) {
    const menu = STEP_ORDER.filter((n) => names.includes(n)).join(',')
    console.log(`goal step=${choice.step} prev=${prev || 'none'} source=${choice.source} fsm=${choice.fsm} why=${why}${why === 'step-failed' ? ` fail=${status}` : ''}${force ? ` force=${force}` : ''} menu=${menu} facts=${text}`)
    const entry = MENU[choice.step]
    // Grounds work borrows gather and sends its own private updates.
    if (why !== 'castle-grounds') activityChat(bot, ctx, choice.step === 'rest' ? 'resting' : ((entry && entry.verb) || choice.step))
  }
}

// Owner 2026-11-14: step flips chatted ~300 `next: X (castle-rule)` lines in
// 12 h. Chat a plain activity only when it differs from the last one said and
// the last was >= 5 min ago; the goal step log keeps every transition.
const ACTIVITY_CHAT_MS = 5 * 60 * 1000
function activityChat(bot, ctx, verb, now = Date.now()) {
  if (!ctx || ctx.activitySaid === verb) return false
  if (typeof ctx.activitySaidAt === 'number' && now - ctx.activitySaidAt < ACTIVITY_CHAT_MS) return false
  ctx.activitySaid = verb
  ctx.activitySaidAt = now
  try { bot.chat(require('./castle').say(ctx.castle?.blueprintVersion, `now ${verb}`)) } catch (_) { /* chat best-effort */ }
  return true
}

// Empty runs (owner 2026-11-18: bot3 castlefetch picked and done on its
// first tick, 167 standing ticks/h): a step that ends done on the tick it
// was dispatched did no work. Twice in a row reads failed:idle, so the
// IDLE_RETRY_MS hold (failHolds) lets the menu pick real work instead.
// ctx.stepDecides counts decide calls since the last pick (applyChoice zeroes it).
function emptyRun(ctx, prev, status, finished) {
  if (!ctx) return status
  const first = (ctx.stepDecides = (ctx.stepDecides || 0) + 1) === 1
  if (!finished) return status
  if (status !== 'done' || !first || !prev || SELF_ADVANCING[prev]) { ctx.emptyDone = null; return status }
  const n = ctx.emptyDone && ctx.emptyDone.step === prev ? ctx.emptyDone.n + 1 : 1
  ctx.emptyDone = { step: prev, n }
  if (n < 2) return status
  ctx.emptyDone = null
  // 8hpy: the hold is text-independent (a drifting facts text released the
  // failed:idle hold every tick, prod bot2 castlefetch 79 empty picks/3 min),
  // and an owed castle kind rides the reason so the next pick targets it.
  ctx.emptyHeld = { ...(ctx.emptyHeld || {}), [prev]: { n, at: Date.now() } }
  let owed = null
  try { const o = require('./behaviours/castlefetch').owedKind(null, ctx); owed = o && o.kind } catch (_) { owed = null }
  const reason = owed ? `no-effect-${owed}` : 'idle'
  if (owed && prev === 'castlefetch') ctx.castleFetchFailKind = owed
  stepFailed(ctx, reason)
  const out = ctx.stepStatus
  console.log(`empty-run step=${prev} n=${n}: done on its first tick twice, holding it status=${out}`)
  return out
}
// Held by empty runs: { n, at } while the IDLE_RETRY_MS window stands, else null.
function emptyHeld(ctx, name) {
  const h = ctx && ctx.emptyHeld && ctx.emptyHeld[name]
  return h && Date.now() - h.at < IDLE_RETRY_MS ? h : null
}
// Last step outcomes (fed to every plan() request via plan-context).
const OUTCOMES_KEPT = 8
function noteOutcome(ctx, step, result) {
  if (!ctx || !step) return
  const ring = Array.isArray(ctx.stepOutcomes) ? ctx.stepOutcomes : (ctx.stepOutcomes = [])
  ring.push({ step, result })
  while (ring.length > OUTCOMES_KEPT) ring.shift()
}

function choosePrepSupply(bot, ctx, facts, prev, finished, text, report) {
  if (!registered('castlefetch')) return null
  const operation = opInFlight(ctx)
  if (operation || bot.pathfinder?.goal) {
    report({ state: 'deferred', reason: operation ? 'work-operation-active' : 'movement-goal-held' })
    return null
  }
  const fetch = require('./behaviours/castlefetch')
  const supply = fetch.prepSupply(bot, ctx, report)
  if (!supply) return null
  applyChoice(bot, ctx, facts, { step: 'castlefetch', source: 'fleet-prep-supply', fsm: 'castlefetch' }, prev, finished, 'verified-project-shortage', text)
  fetch.beginPrepSupply(bot, ctx, supply)
  ctx.idleWhy = null
  return { action: 'castlefetch', sprint: false, source: 'goal-fsm' }
}

function choosePrepPick(bot, ctx, facts, prev, finished, text, result) {
  if (result?.reason !== 'no-guarded-pickaxe' || !registered('equip') || needsFood(facts) ||
      failHolds(ctx, 'equip', text, bot) || stockpileMod.acquireCapacity(ctx, 'stone')) return null
  const pick = require('./behaviours/quarry-pick')
  if (!pick.plan(bot, ctx)) return null
  const quarry = require('./castle-quarry')
  const fetch = require('./behaviours/castlefetch')
  if (!fetch.prepStoneNeed(bot, ctx.castle, 0)) return null
  const source = quarry.prepPickSource(bot, ctx)
  if (!source || !pick.plan(bot, ctx, source)) return null
  const project = ctx.castle
  const start = pick.stand(bot, ctx)
  const safe = (window, started) => {
    const current = pick.stand(bot, ctx, window, started)
    return current && ctx.castle === project && ctx.body?.owner === 'work' && timeWord(bot) === 'day' &&
      !orderedWork(ctx) && !threatNear(bot) && current.world === start.world &&
      current.contact.floor === start.contact.floor && require('./temporary-egress').terrain.same(current.contact, start.contact) &&
      quarry.prepPickSourceOpen(bot, ctx, source)
  }
  applyChoice(bot, ctx, facts, { step: 'equip', source: 'fleet-prep-pick', fsm: 'equip' }, prev, finished, 'guarded-quarry-pick', text)
  ctx.equip ||= {}
  ctx.equip.quarryPick = { source, safe }
  console.log('fleet prep pick craft started')
  ctx.idleWhy = null
  return { action: 'equip', sprint: false, source: 'goal-fsm' }
}

function bankWalkBusy(bot, ctx) {
  const goal = bot.pathfinder?.goal
  return goal && (goal !== ctx.castleGoal || ctx.step !== 'castle')
}

function choosePrepFullBank(bot, ctx, facts, prev, status, finished, text) {
  if (needsFood(facts) || opInFlight(ctx) || stockpileMod.acquireBodyBusy(ctx) ||
      bot.entity?.onGround !== true || bankWalkBusy(bot, ctx) || bot.currentWindow || bot.inventory?.selectedItem ||
      Date.now() < (ctx.prepFullBankRetryAt || 0) || !require('./behaviours/packroom').prepPackLow(bot)) return null
  const hold = { prepFull: true, project: ctx.castle }
  const route = stockpileMod.capacityBankRoute(bot, ctx, hold)
  if (!route) {
    ctx.prepFullBankRetryAt = Date.now() + 5000
    return null
  }
  if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
  const choice = { step: 'stockpile', source: 'capacity', fsm: 'stockpile' }
  applyChoice(bot, ctx, facts, choice, prev, finished, 'fleet-prep-inventory-full', text)
  stockpileMod.startCapacityBank(bot, ctx, 'castle', hold, route)
  noteChoice(bot, ctx, facts, ['stockpile'], choice, prev, status, 'fleet-prep-inventory-full', null, text, 0)
  ctx.idleWhy = null
  return { action: 'stockpile', sprint: false, source: 'goal-fsm' }
}

// Prep-wait rows (idkcraft-h0lo.5): registry order = the old decide order.
// Both supply rows start the one prepSupply executor (it runs once a tick).
const optionProbes = require('./option-probes')
const no = why => ({ feasible: false, why })
const yes = (why, cost = null, gain = null) => ({ feasible: true, why, cost, gain })
// Probes never re-run the chest or quarry scans: they read the admitted
// supply and the verdict prepSupply left this tick (reasons below stop the
// pass before its chest pick; the rest come after it, from the quarry scout).
const PRE_CHEST = new Set(['prep-access-unverified', 'quarry-return-owed', 'stone-reserve-met', 'stocked-chest-needs-slot',
  'work-operation-active', 'movement-goal-held', 'work-body-busy'])
const admittedSupply = (ctx, chest) => {
  const supply = ctx.castleFetch?.prepSupply
  return supply && !!supply.offer?.chest === chest && supply.offer.project === ctx.castle &&
    ctx.step === 'castlefetch' && !isFinished(ctx.stepStatus) ? supply : null
}
const supplyVerdict = (bot, ctx, env) => (env.result?.() || observedFleetPrep(bot, ctx)?.result)?.reason || 'unread'
optionProbes.register({ id: 'supply-bank', tier: 'prep',
  probe(bot, ctx, facts, env) {
    const supply = admittedSupply(ctx, true)
    if (supply) return yes('stocked-chest', null, supply.need)
    const why = supplyVerdict(bot, ctx, env)
    return no(PRE_CHEST.has(why) || why === 'unread' || why === 'no-loaded-stone-demand' ? why : 'no-stocked-chest')
  },
  start: (bot, ctx, facts, env) => env.chooseSupply() })
optionProbes.register({ id: 'supply-quarry', tier: 'prep',
  probe(bot, ctx, facts, env) {
    const supply = admittedSupply(ctx, false)
    if (supply) return yes('admitted', null, supply.need)
    const why = supplyVerdict(bot, ctx, env)
    return no(PRE_CHEST.has(why) ? `skipped-${why}` : why)
  },
  start: (bot, ctx, facts, env) => env.chooseSupply() })
optionProbes.register({ id: 'pick-craft', tier: 'prep',
  probe(bot, ctx, facts, env) {
    if (env.capacityOrder) return no('capacity-order')
    if (env.result?.()?.reason !== 'no-guarded-pickaxe') return no('pick-not-needed')
    if (!registered('equip')) return no('unregistered')
    if (needsFood(facts)) return no('hungry')
    if (failHolds(ctx, 'equip', env.text, bot)) return no('equip-held')
    if (stockpileMod.acquireCapacity(ctx, 'stone')) return no('pack-hold')
    // The executor declined this tick: its source check (a scan) said no, so do not repeat it.
    if (env.pickDeclined) return no('no-recipe-or-source')
    return require('./behaviours/quarry-pick').plan(bot, ctx) ? yes('craftable', null, 1) : no('no-recipe-or-stance')
  },
  start(bot, ctx, facts, env) {
    if (env.prev === 'equip' && !env.finished && ctx.stepPick?.source === 'fleet-prep-pick' && ctx.equip?.quarryPick?.safe()) {
      return { action: 'equip', sprint: false, source: 'goal-fsm' }
    }
    const out = !env.capacityOrder && choosePrepPick(bot, ctx, facts, env.prev, env.finished, env.text, env.result())
    env.pickDeclined = !out
    return out
  } })
optionProbes.register({ id: 'full-pack-bank', tier: 'prep',
  probe(bot, ctx, facts, env) {
    if (env.capacityOrder) return no('capacity-order')
    if (env.result?.()?.state !== 'exhausted') return no('not-exhausted')
    if (env.bankRouteMissing) return no('no-bank-route')
    if (needsFood(facts)) return no('hungry')
    if (opInFlight(ctx) || stockpileMod.acquireBodyBusy(ctx) || bot.entity?.onGround !== true || bankWalkBusy(bot, ctx) ||
        bot.currentWindow || bot.inventory?.selectedItem) return no('body-busy')
    if (Date.now() < (ctx.prepFullBankRetryAt || 0)) return no('retry-hold')
    if (!require('./behaviours/packroom').prepPackLow(bot)) return no('pack-has-room')
    return stockpileMod.capacityBankRoute(bot, ctx, { prepFull: true, project: ctx.castle }) ? yes('bank-route') : no('no-bank-route')
  },
  start(bot, ctx, facts, env) {
    const armed = ctx.prepFullBankRetryAt
    const out = !env.capacityOrder && env.result()?.state === 'exhausted' &&
      choosePrepFullBank(bot, ctx, facts, env.prev, env.status, env.finished, env.text)
    env.bankRouteMissing = !out && ctx.prepFullBankRetryAt !== armed // this tick's route check found none
    return out
  } })

function pendingAcquireBank(bot, ctx, facts) {
  const prep = stockpileMod.prepCapacityDemand(ctx)
  const kind = prep ? 'stone' : ctx?.castleWord?.kind
  const wait = stockpileMod.acquireCapacity(ctx, kind)
  if (!wait || ctx.castle.parked || !require('./behaviours/packroom').ordinaryStorageWork(ctx)) return null
  if (prep ? !wait.prepDrop : !(ctx.castleWord.left > 0)) return null
  const word = facts.castle
  if (typeof word !== 'string' || (word !== 'blocked' && !word.startsWith(kind + '-'))) return null
  if (castleGo(facts, ctx, bot) || (ctx.home?.ownerRequestedBuild && !ctx.home.built)) return null
  if (stockpileMod.acquireBodyBusy(ctx)) return null
  const fetch = require('./behaviours/castlefetch')
  if (prep) {
    const castle = require('./behaviours/castle')
    const have = castle.held(bot, kind)
    return have <= castle.reserveOf(kind) && fetch.prepStoneNeed(bot, ctx.castle, have) > 0 ? wait : null
  }
  return fetch.shortOf(bot, ctx, kind) > 0 ? wait : null
}

// A capacity failure can make the next work step feasible without another
// planner call. Use the existing stockpile step and give the original work
// first refusal once its own hold is released.
function capacityChoice(bot, ctx, facts, prev, status, finished, text, explicitPlan, chooseSupply) {
  const blocked = stockpileMod.capacityFailure(prev, status)
  const pending = pendingAcquireBank(bot, ctx, facts)
  if (!ctx?.capacityBank && !blocked && !pending) return null
  const trip = stockpileMod.currentCapacityBank(ctx)
  const safe = !explicitPlan && facts.time === 'day' && !threatNear(bot)
  if (trip && safe && finished && stockpileMod.fallbackCapacityBank(bot, ctx, trip)) {
    ctx.stepStatus = 'running'
    return { action: 'stockpile', sprint: false, source: 'goal-fsm' }
  }
  if (ctx?.capacityBank && (!trip || !safe || finished)) stockpileMod.cancelCapacityBank(bot, ctx)
  if (!safe) return null
  if (trip || (!blocked && pending && stockpileMod.acquireCanResume(bot, ctx, pending))) {
    if (trip && !finished) return { action: 'stockpile', sprint: false, source: 'goal-fsm' }
    if (trip?.hold?.prepFull || (trip?.hold || pending)?.prepDrop) {
      // The next haul still needs a newly verified source. Let the ordinary
      // fleet chooser re-evaluate construction and the quarry at this pose.
      if (!trip) stockpileMod.releaseAcquireCapacity(ctx, pending)
      return null
    }
    const step = trip?.step || 'castlefetch'
    if ((trip && !trip.ready) || !MENU[step].feasible(facts, bot, ctx) || failHolds(ctx, step, text, bot)) return null
    if (!trip) stockpileMod.releaseAcquireCapacity(ctx, pending)
    const why = trip ? 'inventory-banked' : 'inventory-room'
    const choice = { step, source: 'capacity', fsm: step }
    applyChoice(bot, ctx, facts, choice, prev, finished, why, text)
    noteChoice(bot, ctx, facts, [step], choice, prev, status, why, null, text, 0)
    return { action: step, sprint: false, source: 'goal-fsm' }
  }
  const waiting = pending && (!blocked || prev === 'castlefetch')
  const hold = waiting ? pending : ctx.stepFail?.[prev]
  if (!hold || (!waiting && hold.status !== status)) return null
  if (waiting && Date.now() < (hold.probeAt || 0)) return null
  if (waiting && hold.prepDrop && fleetPrepWaiting(bot, ctx) && !lowHpGated(bot, facts, ctx)) {
    const supply = chooseSupply()
    if (supply) return supply
  }
  const route = stockpileMod.capacityBankRoute(bot, ctx)
  if (!route) {
    if (waiting) hold.probeAt = Date.now() + 5000
    return null
  }
  if (ctx.goal?.commit?.step === prev) require('./commitment').commitFinished(bot, ctx, status)
  const choice = { step: 'stockpile', source: 'capacity', fsm: 'stockpile' }
  applyChoice(bot, ctx, facts, choice, prev, finished, 'inventory-full', text)
  stockpileMod.startCapacityBank(bot, ctx, waiting ? 'castlefetch' : prev, hold, route)
  noteChoice(bot, ctx, facts, ['stockpile'], choice, prev, status, 'inventory-full', null, text, 0)
  return { action: 'stockpile', sprint: false, source: 'goal-fsm' }
}

// A healthy shared farm crew can postpone a snack trip until the order
// is done. Owner plots predating fleetFarm have only the order anchor.
// Eating from inventory and the emergency reflexes run separately.
function preferFarm(bot, ctx) {
  return process.env.BOT_BODY === 'baritone' && ctx?.work && !ctx.paused &&
    ctx.castle?.fleetProject && ctx.castle.phase === 'complete' && !ctx.castle.parked &&
    ctx.farmBuild?.at && orderedFarmPending(ctx) && bot.health >= 16 && bot.food >= 14 &&
    bot.time?.timeOfDay >= 0 && bot.time.timeOfDay < 10800 && !(Date.now() - ctx.lastHurtAt < 5000)
}

function foodRecoveryDecision(bot, ctx, facts, prev, status, finished, text) {
  const foodRecovery = require('./behaviours/food-recovery')
  // failed() before the exit's invalidate: an idle no-target end with no source
  // left made foodExit true, invalidate ran first and failed() saw r.valid=false.
  if (prev === 'foodRecovery' && finished && status !== 'done') foodRecovery.failed(ctx)
  const defer = preferFarm(bot, ctx) && !ctx.foodRecoveryFlight
  const foodExit = prev === 'foodRecovery' && (defer || !foodRecovery.needed(bot, ctx, facts))
  if (foodExit) foodRecovery.invalidate(ctx, defer)
  if (prev === 'foodRecovery' && !finished && !foodExit) {
    return { food: { action: prev, sprint: false, source: 'goal-fsm' }, foodExit }
  }
  if (!defer && prev !== 'foodRecovery' && foodRecovery.available(bot, ctx, facts)) {
    const choice = { step: 'foodRecovery', source: 'survival', fsm: 'foodRecovery' }
    applyChoice(bot, ctx, facts, choice, prev, finished, 'low-health-food', text)
    console.log('goal step=foodRecovery source=survival why=low-health-food')
    return { food: { action: 'foodRecovery', sprint: false, source: 'goal-fsm' }, foodExit }
  }
  return { food: null, foodExit }
}

function emergencyFoodDecision(bot, ctx) {
  const facts = { time: timeWord(bot), health: bot.health, food: bot.food }
  if (ctx.step !== 'foodRecovery' && !needsFood(facts)) return null
  const status = ctx.stepStatus
  return foodRecoveryDecision(bot, ctx, facts, ctx.step, status, isFinished(status), ctx.goalText).food
}

// Decision point: re-decide when there is no step, the step finished
// (done/failed:*), or a force fires (FORCES, textForce). The model picks through chooseStep
// at those points only (same dedup as lastStateKey); the return shape stays
// { action, sprint, source: 'goal-fsm' } — the choice source (laya, only-
// option, fsm-fallback) rides the step log line, the next: chat and the
// goal_* metrics, never the decision source. Logs and chats only on a step
// CHANGE, so a running step with steady facts stays silent.
async function decide(bot, ctx, timing) {
  const facts = goalFacts(bot, ctx, timing)
  dayReset(bot, ctx, facts)
  const text = goalText(facts, ctx && ctx.home)
  lowHpClock(bot, ctx, facts)
  const prev = (ctx && ctx.step) || null
  let status = (ctx && ctx.stepStatus) || null
  let finished = isFinished(status)
  const capacityOrder = orderedWork(ctx) || ctx?.llmOrder?.explicit || (ctx?.taskPlanArgs?.by && ctx.taskPlanArgs.by !== 'self')
  if (ctx?.capacityBank && (capacityOrder || facts.time !== 'day' || threatNear(bot) || !stockpileMod.currentCapacityBank(ctx))) {
    stockpileMod.cancelCapacityBank(bot, ctx)
    status = ctx.stepStatus
    finished = isFinished(status)
  }
  // Stop further chest clicks immediately, then let the open window settle
  // before selecting a different window-owning work step.
  if (prev === 'stockpile' && ctx.stockpileInFlight && failReason(status) === 'capacity-banking-interrupted') {
    return waits.idle(ctx, 'window-settle', waits.DEFAULT_MS, 'goal-fsm')
  }
  // Force probe (vmzq.62): reads status at call time (the gear translation
  // below rewrites it).
  const fires = (name) => FORCE[name].fires(prev, facts, ctx, status, bot, text)
  if (finished && prev === 'gear') {
    const g = gearOutcome(bot, ctx)
    if (g && typeof g === 'object') return g
    if (g) status = g
  }
  const workRun = ctx?.workEpisode
  if (workRun) {
    if (finished || workRun.generation !== stepGen(ctx) || workRun.choice !== prev) {
      finishWorkEpisode(bot, ctx, finished && workRun.choice === prev ? status : null, text)
    } else if (!workRun.reported && Date.now() - workRun.at >= require('./episodes').WORK_WINDOW_MS) {
      const progress = brainCatalogue(bot, ctx)?.get(workRun.choice)?.progress
      require('./episodes').sampleWork(ctx, stepGen(ctx), progress, text)
    }
  }
  if (finished && prev) ctx.observePlanTerminal?.(ctx, prev, status)
  const boundary = `${stepGen(ctx)}:${prev}:${status}`
  const stoneScoutWait = stoneScoutWaits.get(ctx)
  // The stationary scout leaves the finished fetch in place. Its failure was
  // already recorded, including the stone kind stamp consumed on the first tick.
  const recorded = stoneScoutWait?.boundary === boundary && stoneScoutWait.failure === ctx.stepFail?.castlefetch
  if (!recorded && ctx?.workChoice?.boundary !== boundary && !ctx?.workChoice?.boundary?.startsWith(`${boundary}:`)) {
    status = emptyRun(ctx, prev, status, finished)
    if (finished) noteOutcome(ctx, prev, status === 'done' && ctx && ctx.stepPickText === text ? 'done-flat' : status)
    recordOutcome(bot, ctx, facts, prev, status, finished, text)
  }
  // Night-step stickiness (rw4.5): gohome/stay own multi-tick door phases
  // (walk->open->enter->close). A facts-changed re-decision must not preempt
  // them mid-phase: stepping inside flips inside, which would hand stay the
  // step before gohome shuts the door, chats and shelters — and stepping out
  // flips it back before stay says good morning. The phase machine fails
  // itself on real trouble (no-home, cannot-reach), which re-arms choice.
  // In-flight craft windows (craft/equip/stockpile) must not be preempted mid-click:
  // re-deciding on changed facts while the async op runs corrupts the window
  // cursor (live 26.1 lesson: a table placement flips the facts before the
  // sword craft lands). The flags reset on completion, so this holds for a
  // few ticks at most.
  if (!finished && prev && (opInFlight(ctx) || (prev === 'carpet' && require('./behaviours/carpet').busy(ctx)))) {
    return { action: prev, sprint: false, source: 'goal-fsm' }
  }
  // Night forces (ipn.12, table above): they cut through the stickiness.
  let nightFarWalk = false
  let nightNearShelter = false
  try { nightFarWalk = fires('night-far') } catch (_) { nightFarWalk = false }
  try { nightNearShelter = fires('night-near') } catch (_) { nightNearShelter = false }
  const held = stickyHold(bot, ctx, facts, prev, status, finished, nightFarWalk)
  if (held) return held
  const returning = dayReturn(bot, ctx, facts)
  if (returning) {
    if (prev === 'foodRecovery') {
      const interruptedGoal = returning === 'hostiles' ? bot.pathfinder?.goal : null
      require('./behaviours/food-recovery').invalidate(ctx, true, interruptedGoal, ctx.lastGoalKey, returning === 'hostiles')
    }
    if (ctx.chestSearch) ctx.chestSearch = null
    applyChoice(bot, ctx, facts, { step: 'gohome', source: 'survival', fsm: 'gohome' }, prev, finished, returning, text)
    if (returning === 'hostiles' && (prev === 'castle' || prev === 'castlefetch')) {
      const p = bot.entity.position
      const nearby = Object.values(bot.entities || {}).filter(e => e?.position && e.isValid !== false &&
        HOSTILE_NAMES.has(e.name) && p.distanceTo(e.position) <= 16)
      console.log(`castle retreat at=${[p.x, p.y, p.z].map(Math.floor).join(',')} threats=${nearby.map(e => e.name + '@' + [e.position.x, e.position.y, e.position.z].map(Math.floor).join(',')).join('|')} ground=${bot.entity.onGround} hp=${bot.health}`)
    }
    console.log(`goal step=gohome source=survival why=${returning}`)
    return { action: 'gohome', sprint: false, source: 'goal-fsm' }
  }
  const { food, foodExit } = foodRecoveryDecision(bot, ctx, facts, prev, status, finished, text)
  if (food) return food
  // Chest search (owner 2026-11-12): hungry, no meal, no chest with hope -> a
  // bounded leg to find unseen chests, before the menu's forage/hunt.
  const chestSearch = require('./behaviours/chestsearch')
  if (prev === 'chestSearch' && !finished && facts.time === 'day') return { action: prev, sprint: false, source: 'goal-fsm' }
  if (ctx && ctx.chestSearch) { // preempted (dusk, foodRecovery took a sighted chest): the leg is over
    ctx.chestSearch = null
    console.log(`chest search result why=preempted step=${prev}`)
  }
  if (prev !== 'chestSearch' && chestSearch.available(bot, ctx, facts)) {
    ctx.chestSearch = null // a fresh leg: a preempted one's clock does not carry over
    const choice = { step: 'chestSearch', source: 'survival', fsm: 'chestSearch' }
    applyChoice(bot, ctx, facts, choice, prev, finished, 'hungry-no-chest', text)
    console.log('goal step=chestSearch source=survival why=hungry-no-chest')
    return { action: 'chestSearch', sprint: false, source: 'goal-fsm' }
  }
  // The capacity handoff has first refusal on the same prep supply pass.
  // If banking can't run, ordinary prep must not advance the scout twice.
  let prepResult = null
  const chooseSupply = () => {
    if (prepResult) return null
    prepResult = { state: 'deferred', reason: 'work-body-busy' }
    return choosePrepSupply(bot, ctx, facts, prev, finished, text, result => { prepResult = result })
  }
  const capacity = capacityChoice(bot, ctx, facts, prev, status, finished, text, capacityOrder, chooseSupply)
  if (capacity) return capacity
  // Bank between cuts, before the next incompatible drop lands on the ground.
  // A large site can span more chunks than the worker can currently see.
  if (prev === 'castle' && !capacityOrder && !ctx.castleCarry && require('./behaviours/packroom').prepPackLow(bot) &&
      !threatNear(bot) && !lowHpGated(bot, facts, ctx) && fleetPrepWaiting(bot, ctx, true, true)) {
    const bank = choosePrepFullBank(bot, ctx, facts, prev, status, finished, text)
    if (bank) return bank
  }
  const supply = ctx.castleFetch?.prepSupply
  if (supply && prev === 'castlefetch' && !finished && ctx.stepPick?.source === 'fleet-prep-supply' &&
      supply.offer.project === ctx.castle && !ctx.castle.parked && !(ctx.home?.ownerRequestedBuild && !ctx.home.built) && facts.time === 'day' &&
      require('./behaviours/packroom').ordinaryStorageWork(ctx) && !lowHpGated(bot, facts, ctx) && !threatNear(bot)) {
    const castle = require('./behaviours/castle')
    if (castle.nearSite(bot, ctx.castle) && castle.siteLoaded(bot, ctx.castle) && ctx.castlePrep?.unknown === 0 &&
        (facts.castle === 'clear' || facts.castle.endsWith('-batch'))) supply.returnForBuild = true
    return { action: 'castlefetch', sprint: false, source: 'goal-fsm' }
  }
  if (fleetSurfaceReturning(bot, ctx) && !lowHpGated(bot, facts, ctx) && !threatNear(bot)) {
    ctx.taskPlanStep = null
    ctx.idleWhy = null
    const sameReturn = prev === 'gocastle' && ctx.stepPick?.source === 'fleet-covered-return'
    if (sameReturn && finished && require('./behaviours/gocastle').surfaceCooling(bot, ctx)) {
      ctx.idleWhy = 'castle-surface-route'
      const since = ctx.waitPrev?.reason === 'castle-surface-route' ? ctx.waitPrev.since : Date.now() // bound = the fixed retryAt
      return waits.idle(ctx, 'castle-surface-route', ctx.gosite.surface.retryAt - since, 'goal-fsm')
    }
    if (!sameReturn || finished) {
      if (bot.pathfinder?.goal) {
        bot.pathfinder.setGoal(null)
        ctx.lastGoalKey = ''
      }
      applyChoice(bot, ctx, facts, { step: 'gocastle', source: 'fleet-covered-return', fsm: 'gocastle' }, prev, finished, 'covered-below-site', text)
      delete ctx.stepPick.workUntil
      console.log('fleet castle returning to the surface from a covered tunnel')
    }
    return { action: 'gocastle', sprint: false, source: 'goal-fsm' }
  }
  // h0lo.4: a live stall-round pick (task.js genericTick) outranks the bounded waits below.
  // h0lo.7: a picked probe row stays in the prep branch, which starts it.
  const rowPick = waitPickLive(bot, ctx) && ctx.stallPreempt.row ? ctx.stallPreempt.step : null
  const stallHeld = !rowPick && waitPickLive(bot, ctx)
  if (facts.time === 'day' && ctx.castle?.fleetProject && !(ctx.home?.ownerRequestedBuild && !ctx.home.built) &&
      !lowHpGated(bot, facts, ctx) && !threatNear(bot)) {
    const quarry = require('./castle-quarry')
    const owed = quarry.savedReturn(bot, ctx)
    if (owed && quarry.active(bot, ctx)) delete ctx.quarryOwed
    else if (owed) {
      // Enclosed route searches can take several ticks without moving.
      // Only a changed footing demonstrates progress across that gap.
      const p = bot.entity.position
      const feet = [p.x, p.y, p.z].map(Math.floor).join(',')
      const hold = ctx.quarryOwed
      const now = Date.now()
      if (hold?.entry !== owed || (now - hold.seen > 5000 && feet !== hold.feet)) {
        ctx.quarryOwed = { entry: owed, since: now }
      }
      Object.assign(ctx.quarryOwed, { seen: now, feet })
    }
    // A receipt nothing resumes must not hold the body forever: retire it and fall through to other work.
    if (owed && ctx.quarryOwed && Date.now() - ctx.quarryOwed.since > QUARRY_OWED_MAX_MS) {
      console.log(`castle quarry: retiring an owed return nothing resumed for ${Math.round((Date.now() - ctx.quarryOwed.since) / 1000)}s`)
      delete ctx.quarryOwed
      quarry.retireSaved(bot, ctx)
      if (ctx.stepPick?.source === 'quarry-return-owed') {
        stepDone(ctx)
        status = ctx.stepStatus
        finished = true
        if (ctx.stepPick) delete ctx.stepPick.workUntil
      }
    } else if (owed && !(stallHeld && !quarry.active(bot, ctx))) {
      if (quarry.active(bot, ctx)) return { action: 'castlefetch', sprint: false, source: 'goal-fsm' }
      // The return executor already had first refusal. Keep a step it can
      // resume from instead of letting an unrelated job move the body.
      if (prev !== 'castle' || finished || ctx.stepPick?.source !== 'quarry-return-owed') {
        applyChoice(bot, ctx, facts, { step: 'castle', source: 'quarry-return-owed', fsm: 'castle' }, prev, finished, 'quarry-return-owed', text)
      }
      ctx.idleWhy = 'quarry-return-owed'
      return waits.idle(ctx, 'quarry-return-owed', QUARRY_OWED_MAX_MS, 'quarry-return-owed')
    }
  }
  // Give alternatives 30 seconds. Clear work can also be a cut or an
  // access job with no stone offer. Recheck it while resting.
  const prepResume = !stallHeld && prev === 'rest' && facts.castle === 'clear' &&
      prepWaitReleased(ctx) && ctx.fleetPrepBound.releaseUntil - Date.now() <= PREP_RELEASE_MS - 30_000 &&
      fleetPrepWaiting(bot, ctx, true)
  if (prepResume) ctx.fleetPrepBound = null
  const prepWaiting = !stallHeld && !(activePasture(ctx, facts) && !finished && ctx.farmBuild.built) &&
    fleetPrepWaiting(bot, ctx) && !prepWaitReleased(ctx)
  // The ordinary stone leg checks the bank first. A failed quarry entrance
  // can be bypassed only by the same verified prep-supply approach scout.
  const stoneFailure = ctx.stepFail?.castlefetch
  if (!stallHeld && !prepWaiting && prev === 'castlefetch' && finished && status === stoneFailure?.status &&
      facts.castle === 'stone-none' && ctx.castleWord?.prepWait && ctx.castleWord.kind === 'stone' &&
      !capacityOrder && !needsFood(facts) && !threatNear(bot) && fleetPrepWaiting(bot, ctx, true) &&
      Date.now() - stoneFailure?.at < STONE_SCOUT_WAIT_MS &&
      require('./behaviours/castlefetch').prepEntranceHold(bot, ctx)) {
    const choice = chooseSupply()
    if (choice) return choice
    // Keep the pose and generation that the unfinished scout is reading.
    // Unlike the blocked prep wait, this branch releases to the ordinary menu
    // when the scout stops making progress or its short window ends.
    if (prepResult?.state === 'searching') {
      stoneScoutWaits.set(ctx, { boundary, failure: stoneFailure })
      reportFleetPrep(bot, ctx, prepResult)
      return waits.idle(ctx, 'fleet-prep-scout', STONE_SCOUT_WAIT_MS, 'fleet-prep-scout')
    }
  }
  if (prepWaiting && !lowHpGated(bot, facts, ctx) && !threatNear(bot)) {
    ctx.taskPlanStep = null // only autonomous pins can reach this branch
    const env = { prev, status, finished, text, capacityOrder, chooseSupply, result: () => prepResult }
    const choice = optionProbes.startFirst(bot, ctx, facts, env, 'prep')
    if (choice) return choice
    if (rowPick && !ctx.stallPreempt.started) { // once per pick: the castle tick owns it after
      // h0lo.7: the picked row after a fresh probe; a stale pick falls back to the
      // first feasible row in registry order this same tick (prep rows just declined).
      const verdicts = optionProbes.probeAll(bot, ctx, facts, env, 'access')
      const ok = id => verdicts.some(v => v.id === id && v.feasible)
      const row = optionProbes.rows('access').find(r => r.id === rowPick && ok(r.id)) || optionProbes.rows('access').find(r => ok(r.id))
      const picked = row && row.start(bot, ctx, facts, env)
      if (picked) {
        ctx.stallPreempt.started = row.id
        return picked
      }
    }
    if (prev !== 'castle' || finished || ctx.stepPick?.source !== 'fleet-prep-wait') {
      // The castle wait issues no path of its own to replace an exploration walk.
      if (prev && prev !== 'castle' && bot.pathfinder?.goal) {
        bot.pathfinder.setGoal(null)
        ctx.lastGoalKey = ''
      }
      applyChoice(bot, ctx, facts, { step: 'castle', source: 'fleet-prep-wait', fsm: 'castle' }, prev, finished, 'prep-blocked', text)
      delete ctx.stepPick.workUntil // new material/access is reconsidered on the next tick
    }
    // Every row above started nothing; the ledger's heartbeat probes them all.
    // Access rows (wall-access, departure, clear-blocker) are registered by castle.js (h0lo.6).
    reportFleetPrep(bot, ctx, prepResult, () => ['prep', 'access'].map(tier =>
      optionProbes.ledger(optionProbes.probeAll(bot, ctx, facts, env, tier))).join(','))
    ctx.idleWhy = 'fleet-prep-wait'
    prepWaitClock(ctx)
    waits.wait(ctx, 'fleet-prep-wait')
    return { action: 'castle', sprint: false, source: 'goal-fsm' }
  }
  if (ctx.idleWhy === 'fleet-prep-wait' || ctx.idleWhy === 'castle-surface-route') ctx.idleWhy = null
  const order = orderedWork(ctx)
  const pick = ctx?.stepPick?.step === prev ? ctx.stepPick : null
  const recovery = pick?.recovery
  const sameOrder = recovery && recovery.order === order?.order
  const now = Date.now()
  // A work choice can arrive during the two drop-settle ticks after a dig.
  if ((prev === 'farm' || prev === 'farmbuild') && !finished && !order && !ctx.taskPlanArgs && !ctx.llmOrder &&
      facts.time === 'day' && !needsFood(facts) && ctx.farm?.replantUntil > now &&
      (ctx.farm.replant || ctx.farm.busy || ctx.farm.pendingPlant?.replant)) {
    return { action: prev, sprint: false, source: 'goal-fsm' }
  }
  const recoveryExpired = sameOrder && now >= recovery.until
  const explicitPlan = ctx?.llmOrder?.explicit || (ctx?.taskPlanArgs?.by && ctx.taskPlanArgs.by !== 'self')
  // Finish the physical descent before optional work (e.g. farm upkeep)
  // can take over. Survival, owner orders and finished steps still win.
  if (prev === 'castle' && !finished && !order && !explicitPlan &&
      require('./behaviours/castle').towerAloft(ctx.castle)) {
    return { action: prev, sprint: false, source: 'goal-fsm' }
  }
  const sharedDwell = pick?.workUntil > now && pick.ownerOrder === order?.order
  const castleRetry = ctx?.stepFail?.castle
  const routeRetry = castleRetry?.status === 'failed:castle-site-route' ? castleRetry : null
  // A ready route can reclaim the body from optional fallback work. Keep
  // the retry until this project can actually run, including after an order.
  const st = ctx.castle
  const ownerBuild = ctx.home?.ownerRequestedBuild && !ctx.home.built
  const inspection = !finished && activePasture(ctx, facts) && ctx.farmBuild.built
  const glazing = !!st && ctx.castleWord?.glazing === st && ['pane-none', 'pane-batch'].includes(facts.castle)
  const sweep = (glazing || (facts.castle === 'clear' && ctx.castleWord?.scaffoldSweep)) && !ownerBuild &&
    !ctx.taskPlanStep && !ctx.llmOrder && !opInFlight(ctx) && !ctx.deforest
  // The cleanup trip is part of the shared build. Use only
  // feasible steps so failed routes, survival and owner orders still win.
  if (facts.time === 'day' && !order && !explicitPlan && (sweep || towerCleanup(ctx)) &&
      (glazing || facts.castle === 'clear' || facts.castle === 'tidy') && !needsFood(facts) && !threatNear(bot) &&
      !lowHpGated(bot, facts, ctx) && !(ctx.castleRepairYieldUntil > now)) {
    const menu = menuNames(facts, bot, ctx, text)
    // A large sweep can last hours. Finish a started batch or pasture
    // visit, and let one helper prepare floors while the rest keep digging.
    if (sweep && !finished && (activeCarpet(ctx, facts) ||
        (inspection && require('./behaviours/farmbuild').flockReady(bot, ctx)))) {
      return { action: prev, sprint: false, source: 'goal-fsm' }
    }
    const crew = sweep && require('./fleet-castle').roster()
    if (crew?.length > 1 && crew.at(-1) === bot.username && st?.phase === 'complete' &&
        (finished || ['castle', 'rest', 'explore'].includes(prev)) && !bot.currentWindow &&
        !ctx.castleFlight && !ctx.castlePickup && !ctx.castleCarry &&
        !(ctx.castleGoal && bot.pathfinder?.goal === ctx.castleGoal && bot.pathfinder.isMoving()) &&
        require('./behaviours/carpet').ready(bot, ctx, facts, now, true, true)) {
      const choice = { step: 'carpet', source: 'goal-fsm', fsm: 'carpet' }
      applyChoice(bot, ctx, facts, choice, prev, finished, 'carpet-floor', text)
      noteChoice(bot, ctx, facts, ['carpet'], choice, prev, status, 'carpet-floor', null, text, 0)
      return { action: 'carpet', sprint: false, source: 'goal-fsm' }
    }
    // A loaded sweep can reach the apron beyond the return-to-centre
    // radius. Don't turn the worker around on every boundary crossing.
    const steps = glazing ? [facts.castle === 'pane-none' ? 'castlefetch' : 'castle']
      : sweep ? ['castle', 'gocastle'] : ['gocastle', 'castle']
    const step = steps.find(name => menu.includes(name))
    if (step && !picklessCastle(facts, menu)) {
      if (finished || prev !== step) {
        const choice = { step, source: 'castle-rule', fsm: step }
        const why = glazing ? 'castle-glazing' : sweep ? 'castle-cleanup' : 'tower-cleanup'
        applyChoice(bot, ctx, facts, choice, prev, finished, why, text)
        noteChoice(bot, ctx, facts, menu, choice, prev, status, why, null, text, 0)
      }
      return { action: step, sprint: false, source: 'goal-fsm' }
    }
  }
  const free = !prev || finished || ['rest', 'explore', 'fun'].includes(prev)
  const upkeep = process.env.BOT_BODY === 'baritone' && facts.time === 'day' && !order && !explicitPlan &&
    !needsFood(facts) && !ctx.taskPlanStep && !ctx.llmOrder && !(ctx.farm?.replantUntil > now) &&
    !threatNear(bot, inspection || activeCarpet(ctx, facts) ? 5 : 10, 1, activeCarpet(ctx, facts) ? ctx : null)
  if (prev === 'farm' && pick?.feed && !finished) {
    if (upkeep && !ownerBuild) return { action: prev, sprint: false, source: 'goal-fsm' }
    // A real farm order can reuse this step name. Drop the animal target
    // before normal farming or a survival decision can claim the body.
    delete pick.feed
    stepDone(ctx)
    finished = true
  }
  // Check the wider grounds before discretionary visits to the flock.
  // A requested tidy can reclaim the body even during a routine visit.
  if (upkeep && st?.phase === 'complete' && !opInFlight(ctx)) {
    const castle = require('./behaviours/castle')
    const requested = castle.manualGrounds(st, now)
    // Crossing the castle visit radius must not turn a shepherd around
    // mid-trip or leave an animal midway through an open gate.
    const pen = ctx.farmBuild?.pen
    const tending = inspection && (ctx.farmBuild.walkKey === 'pasture' ||
      pen?.ep || pen?.breed || pen?.shut || pen?.done || pen?.breedShut || pen?.supply)
    if (tending && !requested && !ownerBuild) return { action: prev, sprint: false, source: 'goal-fsm' }
    if (!ownerBuild && !require('./castle').isLighthouse(st.blueprintVersion) &&
        (requested || free || inspection || prev === 'gocastle') &&
        gocastleGo(facts, bot, ctx) && !failHolds(ctx, 'gocastle', text, bot)) {
      if (finished || prev !== 'gocastle') {
        const choice = { step: 'gocastle', source: 'castle-rule', fsm: 'gocastle' }
        applyChoice(bot, ctx, facts, choice, prev, finished, 'grounds-visit', text)
        noteChoice(bot, ctx, facts, ['gocastle'], choice, prev, status, 'grounds-visit', null, text, 0)
      }
      return { action: 'gocastle', sprint: false, source: 'goal-fsm' }
    }
    if (castle.tidyMs() > 0 && (requested || (!castle.manualActive(st, now) && free && !ownerBuild))) {
      const grounds = require('./behaviours/castle-grounds').ready(bot, ctx, now, requested)
      if (grounds) {
        const choice = { step: 'gather', source: 'goal-fsm', fsm: 'gather' }
        const why = grounds.tree ? 'whole-tree' : 'castle-grounds'
        applyChoice(bot, ctx, facts, choice, prev, finished, why, text)
        if (grounds.tree) ctx.stepPick.tree = grounds.tree
        else ctx.stepPick.grounds = grounds
        noteChoice(bot, ctx, facts, ['gather'], choice, prev, status, why, null, text, 0)
        return { action: 'gather', sprint: false, source: 'goal-fsm' }
      }
    }
  }
  // Furnishing and flock upkeep may borrow idle daytime work. Never start
  // a room walk in the middle of construction or an explicit task.
  if (upkeep && !ownerBuild) {
    // An underway inspection needs the same warning band as the outbound
    // walk. Otherwise unrelated chores can reclaim it before arrival.
    if (inspection && require('./behaviours/farmbuild').flockReady(bot, ctx) && MENU.farmbuild.feasible(facts, bot, ctx)) {
      return { action: prev, sprint: false, source: 'goal-fsm' }
    }
    const carpet = require('./behaviours/carpet')
    if (prev === 'carpet' && !finished) return { action: prev, sprint: false, source: 'goal-fsm' }
    // A blocked fleet helper can spend its rest window on its scheduled
    // pasture visit. Leave active prep and unsupplied workers alone.
    if (prev === 'rest' && st?.phase === 'prep' && st.fleetProject && prepWaitReleased(ctx) &&
        facts.castle === 'blocked' && facts.health >= 16 && !opInFlight(ctx) &&
        ctx.farmBuild?.pasture && ctx.farmBuild.built && bot.inventory.items().some(i => i.name === 'wheat' && i.count > 0) &&
        require('./behaviours/farmbuild').visitDue(bot, ctx.farmBuild) &&
        !nightHurt(facts) && !failHolds(ctx, 'farmbuild', text, bot)) {
      const choice = { step: 'farmbuild', source: 'goal-fsm', fsm: 'farmbuild' }
      applyChoice(bot, ctx, facts, choice, prev, finished, 'flock-upkeep', text)
      // Bind this single visit to the released project. A new castle still takes priority.
      ctx.stepPick.pastureProject = st.fleetId
      noteChoice(bot, ctx, facts, ['farmbuild'], choice, prev, status, 'flock-upkeep', null, text, 0)
      return { action: 'farmbuild', sprint: false, source: 'goal-fsm' }
    }
    if (free &&
        (!st || st.parked || st.phase === 'complete')) {
      const feed = !opInFlight(ctx) && require('./behaviours/nearby-feed').ready(bot, ctx, now)
      if (feed) {
        const choice = { step: 'farm', source: 'goal-fsm', fsm: 'farm' }
        applyChoice(bot, ctx, facts, choice, prev, finished, 'nearby-feed', text)
        ctx.stepPick.feed = feed
        noteChoice(bot, ctx, facts, ['farm'], choice, prev, status, 'nearby-feed', null, text, 0)
        return { action: 'farm', sprint: false, source: 'goal-fsm' }
      }
      const flock = require('./behaviours/farmbuild').flockReady?.(bot, ctx) &&
        MENU.farmbuild.feasible(facts, bot, ctx) && !failHolds(ctx, 'farmbuild', text, bot)
      const tree = !flock && !opInFlight(ctx) && require('./behaviours/tree-work').ready(bot, ctx, now)
      // A perpetually ready pasture used to starve the last castle tiles.
      // Only a supplied castle repair can precede a fresh flock visit.
      const furnish = !tree && carpet.ready(bot, ctx, facts, now, flock)
      const step = furnish ? 'carpet' : flock ? 'farmbuild' : tree ? 'gather' : null
      if (step) {
        const choice = { step, source: 'goal-fsm', fsm: step }
        const why = furnish ? 'carpet-floor' : flock ? 'flock-upkeep' : 'whole-tree'
        applyChoice(bot, ctx, facts, choice, prev, finished, why, text)
        if (tree) ctx.stepPick.tree = tree
        noteChoice(bot, ctx, facts, [step], choice, prev, status, why, null, text, 0)
        return { action: step, sprint: false, source: 'goal-fsm' }
      }
    }
  }
  const routeMenu = facts.time === 'day' && !order && !explicitPlan && !ownerBuild &&
    st?.fleetProject && !st.parked && routeRetry?.fleetId === st.fleetId &&
    routeRetry?.workRetryAt && !failHolds(ctx, 'castle', text, bot)
    ? menuNames(facts, bot, ctx, text) : null
  const retryCastle = routeMenu && goalFsm(facts, routeMenu.filter(step => step !== 'fun')) === 'castle'
  const pins = readPins(ctx)
  // h0lo.4: a wait-round pick breaks the shared-work dwell only while nothing progressed
  // since the round (a castle that found work again keeps the body).
  const waitPick = prev === 'castle' && waitPickLive(bot, ctx) && pins.planStep === ctx.stallPreempt.step
  const fleetMenu = !pins.commitActive && ctx.yieldChooserExplore &&
    metrics.measureDecision(bot, 'goal.fleetCandidates', () => ctx.yieldChooserExplore(bot, ctx, facts))
  if (fleetMenu) { facts.pinned = 'none'; facts.pinCount = 0 }
  if (!finished && !retryCastle && !fleetMenu && !waitPick && (sharedDwell || (sameOrder && !recoveryExpired)) && facts.time === 'day' &&
      !explicitPlan && !threatNear(bot)) return { action: prev, sprint: false, source: 'goal-fsm' }
  // A cooled block can become available with unchanged facts (including
  // while the body is resting). Consume the clock edge once.
  let retryOpened = false
  if (facts.time === 'day') {
    for (const failure of Object.values(ctx?.stepFail || {})) {
      if (failure !== routeRetry && failure?.workRetryAt && now >= failure.workRetryAt) {
        delete failure.workRetryAt
        retryOpened = true
      }
    }
  }
  const { chainOwns, fetchRetry, gateOpened, buildRetry, siteRetry } = gateForces(fires)
  const planStep = fleetMenu ? null : pins.planStep
  let { commitStep, commitActive } = pins
  const commitForce = commitForceFor(bot, ctx, facts, text, commitActive, commitStep)
  const siteFarWalk = siteFarFor(bot, ctx, facts, prev, status, finished, commitStep)
  // h0lo.25: an expired prep wait re-arbitrates once (the pick then carries another source).
  const prepRelease = prev === 'castle' && pick?.source === 'fleet-prep-wait' && prepWaitReleased(ctx)
  // A finished window step ends the window early (before any re-pick, so
  // the ended choice is never re-pinned below): failed names its reason,
  // done re-measures against the dispatch snapshot.
  const commitEnded = commitActive && finished && prev && prev === commitStep
  // Step commitment (idkcraft-vmzq.4): a text move re-decides a running
  // step only through textForce (a word force, the step left the menu, or
  // the FSM answer moved) — no per-suppressor holds.
  let factsForce = false
  if (prev && !finished && ctx) {
    try { factsForce = textForce(prev, facts, bot, ctx, status, text) } catch (_) { factsForce = ctx.goalText !== text }
  }
  if (!prev || finished || fleetMenu || retryOpened || retryCastle || (recovery && (!sameOrder || recoveryExpired)) ||
      (pick?.workUntil && pick.ownerOrder !== order?.order) || foodExit || factsForce || chainOwns || nightFarWalk || nightNearShelter || siteFarWalk || prepResume || prepRelease || fetchRetry || siteRetry || gateOpened || buildRetry || planStep || commitForce) {
    if (commitEnded) {
      try {
        require('./commitment').commitFinished(bot, ctx, status) // oqul.5: task.js registers it
      } catch (_) { /* window best-effort */ }
      commitActive = false
      commitStep = null
    }
    const ordinary = fleetMenu || routeMenu || menuNames(facts, bot, ctx, text)
    const workBrain = typeof ctx?.brain?.workChoice === 'function'
    // An autonomous one-shot plan is a preference at its work boundary.
    // Explicit order arguments and active commitments keep their pins.
    const preferred = workBrain && !waitPick && facts.time === 'day' && !commitActive && !ctx.taskPlanArgs && !ctx.llmOrder &&
      planStep && ordinary.includes(planStep) && !picklessCastle(facts, ordinary) ? planStep : null
    const { names, planApplied, commitApplied } = retryCastle ? { names: ordinary } :
      metrics.measureDecision(bot, 'goal.pinCandidates', () =>
        pinMenu(bot, ctx, facts, ordinary, preferred ? null : planStep, commitActive, commitStep))
    const why = retryCastle ? 'route-retry' : planApplied || commitApplied ? 'task-plan' : !prev ? 'start' : finished ? (status === 'done' ? 'step-done' : 'step-failed') : nightFarWalk ? 'night-far' : nightNearShelter ? 'night-near' : siteFarWalk ? 'site-far' : prepRelease ? 'prep-wait-bounded' : 'facts-changed'
    const gateFired = { chain: chainOwns, 'fetch-retry': fetchRetry, 'gate-opened': gateOpened, 'build-retry': buildRetry, 'site-retry': siteRetry, 'night-far': nightFarWalk, 'night-near': nightNearShelter }
    const force = forceName(bot, ctx, facts, prev, status, text, gateFired)
    const t0 = Date.now()
    // Strategic context (idkcraft-u19u phase 2): the task-owned chooser
    // wired via ctx (taskTick runs before decide) — no require here, the
    // layering gate (oqul.1) forbids goal.js from reaching the task layer.
    let stratExtra = null
    try {
      if (ctx && (typeof ctx.strategicChoose === 'function' || typeof ctx.deadlockChoose === 'function')) stratExtra = { bot, ctx, choose: ctx.strategicChoose, deadlock: ctx.deadlockChoose }
    } catch (_) {
      stratExtra = null
    }
    const orderRecovery = order && !ordinary.includes(order.id) && failHolds(ctx, order.id, text, bot)
    if (workBrain && (preferred || !prev || finished || recoveryExpired)) {
      stratExtra = { ...stratExtra, bot, preferred, orderRecovery,
        workBoundary: `${stepGen(ctx)}:${prev}:${status}${preferred ? `:${preferred}` : ''}` }
    }
    if (workBrain && (planApplied || commitApplied)) stratExtra = { ...stratExtra, hardPin: 'task-plan' }
    const choice = retryCastle ? { step: 'castle', source: 'castle-route-retry', fsm: 'castle' } :
      await chooseStep(ctx && ctx.brain, facts, names, ctx && ctx.home, stratExtra, ctx, bot)
    if (choice.source === 'jev-work-pending') return waits.idle(ctx, 'jev-work-pending', waits.DEFAULT_MS, 'jev-work-pending')
    if (preferred && ctx.taskPlanStep === preferred && choice.source !== 'night-rule') ctx.taskPlanStep = null
    if (planApplied || commitApplied) choice.source = 'task-plan'
    if (orderRecovery && choice.step !== order.id &&
        (choice.source === 'jev-work' || choice.source === 'fsm-fallback')) {
      choice.recovery = { order: order.order, until: Date.now() + WORK_DWELL_MS }
    }
    const ms = Date.now() - t0
    applyChoice(bot, ctx, facts, choice, prev, finished, why, text)
    if (retryCastle) delete routeRetry.workRetryAt
    if (ctx.brain?.workFeedback && (choice.workBy || (choice.model && choice.source === choice.model))) {
      const progress = brainCatalogue(bot, ctx)?.get(choice.step)?.progress
      require('./episodes').beginWork(bot, ctx, choice.step, stepGen(ctx), progress, text, {
        by: choice.workBy || choice.model, conf: choice.confidence,
      })
    }
    noteChoice(bot, ctx, facts, names, choice, prev, status, why, force, text, ms)
  }
  return { action: ctx.step, sprint: false, source: 'goal-fsm' }
}

module.exports = { castleSiteCentre, releaseWorkDwell, fleetPrepWaiting, fleetPrepResult, fleetSurfaceReturning, emptyRun, emptyHeld, noteOutcome, activityChat, ACTIVITY_CHAT_MS, opInFlight, FORCES, MENU, STEP_ORDER, AUTONOMOUS_EXPLORE_RADIUS, NEED_LOGS, NEED_PLANKS, NEED_PLANKS_V1, needPlanks, timeWord, goalFacts, goalText, goalFsm, menuNames, decide, emergencyFoodDecision, chooseStep, shapeGoalMenu, stepWhy, restWhy, failHolds, registered, STEP_CRITERIA, ASK_INSTRUCTIONS, logBucket, plankBucket, siteFor, adoptHome, chatStep, STEP_CHAT_SAME_MS, gatherFailedHolds, CASTLEFETCH_RETRY_MS, CASTLEFETCH_PARK_FAILS, FORAGE_RETRY_MS, BUILD_RETRY_MS, LOW_HP_GATE_MS, lowHpGated, taskParked, PARK_FORAGE_RADIUS, packFull, homeLegVetoed, stockpileSiteBranch, GOSITE_DIST, displacedFromCastle, castleBandHome, textForce, recordOutcome, noteLoop, loopBlocked, castleGo, castleFetchWhy, acquireWhy }
module.exports.observedFleetPrep = observedFleetPrep
module.exports.castlePlanningEvidence = castlePlanningEvidence
module.exports.waitPickLive = waitPickLive
module.exports._applyChoice = applyChoice
