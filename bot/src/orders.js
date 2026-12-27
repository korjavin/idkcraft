'use strict'

// Player orders (idkcraft-6x7.1): mechanically moved from index.js — the
// set*-API of the ticker object. Bodies are verbatim except the shared
// closure lets, which go through the box (accessors owned by createTicker).
const Vec3 = require('vec3')
const { resolvePlayer } = require('./perception')
const worker = require('./worker')
const { findNearest, loadedSearchRadius, startFarSearch } = require('./behaviours/scout')
const { clearPendingSearch, startBlockOrder } = require('./chat')
const { CHAT_LIMIT } = require('./commands')
const { verdict } = require('./stuck')
const goal = require('./goal')
const stallStatus = require('./stall-status')
const memory = require('./memory')
const { stopDeferredFarmBuilder } = require('./farm-order')
const metrics = require('./metrics')
const bringMod = require('./behaviours/bring')
const woolMod = require('./behaviours/wool')
const bedMod = require('./behaviours/bed')
const bedsMod = require('./behaviours/beds')
const craftanyMod = require('./behaviours/craftany')
const deforest = require('./behaviours/deforest')
const { clearGoal } = require('./behaviours/util')
const flatMod = require('./behaviours/flat')
const reforestMod = require('./behaviours/reforest')
const buildMod = require('./behaviours/build')
const homeMod = require('./behaviours/home')
const taskMod = require('./task')
const residence = require('./residence')
const llmOrders = require('./llm-orders')

// Recipe fallback wiring (idkcraft-6ci5.2): bringitem owns the refusal branch
// and the capability table but cannot require llm-orders (require-graph
// cycle — lazy requires count the same). The edge lives here, where both
// modules are already visible. The mine leg rides the same table from the
// sibling's own file when 6ci5.1 lands (bring.js already requires bringitem).
bringMod.setRecipeSource({
  plan: (bot, ctx, target, opts) => llmOrders.planRecipe(bot, ctx, target, opts),
  timeoutMs: llmOrders.RECIPE_TIMEOUT_MS,
  enabled: () => llmOrders.enabled(),
})

// Chat cap (commands.js CHAT_LIMIT): an overlong status line clips with '…'.
function clipStatus(line) {
  const s = String(line)
  return s.length > CHAT_LIMIT ? s.slice(0, CHAT_LIMIT - 1) + '…' : s
}

// Owner 2026-11-14: status is at most 3 plain lines — what I do (and the
// castle progress), what blocks me, and my body/place only when notable.
const CASTLE_STEPS = new Set(['castle', 'castlefetch', 'bank', 'gocastle'])
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1)
function statusLines(bot, ctx, followName, now = Date.now()) {
  const castleMod = require('./behaviours/castle')
  const c = ctx.castle
  const prog = c && c.progress && c.progress.total > 0 ? c.progress : null
  const castleText = () => {
    if (!prog) return ''
    if (c.phase === 'complete') return ' (castle complete)'
    const rate = castleMod.castleRate(ctx, now)
    return `: ${prog.done}/${prog.total} (${Math.floor(prog.done * 100 / prog.total)}%)${rate !== null ? `, ~${rate} blocks/h` : ''}`
  }
  const step = ctx.step
  const pick = ctx.stepPick && ctx.stepPick.step === step ? ctx.stepPick : null
  const mins = pick && typeof pick.at === 'number' ? Math.floor((now - pick.at) / 60000) : 0
  const since = mins >= 1 ? ` for ${mins} min` : ''
  let doing
  if (ctx.lead) doing = `Leading ${ctx.lead.by || 'you'}`
  else if (ctx.paused || (ctx.flat && ctx.flat.parked)) doing = 'Parked — say go work or follow me'
  else if (ctx.pendingSearch?.ticket && ctx.pendingSearch.cursor) {
    const cur = ctx.pendingSearch.cursor
    doing = `Looking for a castle site — ${cur.i}/${cur.cands.length} checked this pass`
  }
  else if (ctx.gocastle) doing = 'Going to the castle'
  else if (ctx.comehome) doing = 'Coming home'
  else if (ctx.bring) doing = `Bringing ${ctx.bring.want || ''} ${ctx.bring.name || ctx.bring.drop || 'items'}`.replace('  ', ' ')
  else if (ctx.deforest?.tidy) doing = `Tidying — removed ${ctx.deforest.cut}, checking ${ctx.deforest.logs.length} more`
  else if (ctx.patch?.wait) doing = 'Patching holes — checking fleet progress'
  else if (ctx.patch?.tidy && !ctx.patch.patchOrder) doing = `Tidying — ${ctx.patch.placed}/${ctx.patch.targets.length} dirt placed on this level`
  else if (ctx.patch) doing = `Patching holes — ${ctx.patch.placed}/${ctx.patch.targets.length} dirt placed`
  else if (ctx.deforest) doing = `Deforesting — cut ${ctx.deforest.cut}, stored ${ctx.deforest.stored} planks`
  else if (ctx.flat) doing = 'Flattening the ground'
  else if (!ctx.work) doing = `Following ${followName || 'you'}`
  else if (step === 'castle' && c?.phase === 'prep') {
    const left = ctx.castlePrep?.remaining
    doing = 'Preparing the castle site' + (left ? ` — ${left} terrain tasks visible` : '') + since
  }
  else if (!step || step === 'rest') doing = 'Idle — nothing useful to do right now'
  else {
    const entry = goal.MENU[step]
    doing = cap((entry && entry.verb) || step) + (CASTLE_STEPS.has(step) ? castleText() : '') + since
  }
  const lines = [doing]
  let plan = null
  try { plan = llmOrders.statusLine(ctx) } catch (_) { plan = null }
  // What blocks me / what I need: the first that applies.
  let need = null
  const f = ctx.castleFetch
  const cw = ctx.castleWord
  const stall = stallStatus.status(bot, ctx, now)
  let stuck = false
  try { stuck = verdict(ctx).state === 'STUCK' } catch (_) { stuck = false }
  if (plan) need = plan
  else if (stuck || (ctx.recovery && ctx.recovery.action)) need = 'Stuck — trying to get free'
  else if (stall) need = stall
  else if (ctx.lastPathStatus === 'noPath' || ctx.lastPathStatus === 'timeout') need = "Can't find a way to my target"
  else if (c && c.taskPark) need = 'Castle on hold — no progress lately, I will retry later'
  else if (ctx.home && ctx.home.taskPark) need = 'House on hold — no progress lately, I will retry later'
  else if (step === 'castlefetch' && f && f.kind) need = `Short on ${f.kind}${f.haul ? ` (need ${f.haul})` : ''} — fetching it`
  else if (cw && cw.word === 'blocked' && cw.kind) need = `Out of ${cw.kind} — ${cw.left || 'some'} blocks still need it`
  else if (ctx.beds && ctx.beds.noWool && !require('./behaviours/beds').knownWoolChest(bot, ctx)) need = 'No wool for beds — looking for sheep' // stocked wool: no ask
  if (need) lines.push(need)
  // Body and place, only when notable.
  const notes = []
  if (typeof bot.health === 'number' && bot.health <= 10) notes.push(`health ${Math.round(bot.health)}/20`)
  if (typeof bot.food === 'number' && bot.food <= 10) notes.push(`food ${Math.round(bot.food)}/20`)
  try {
    const t = bot.time && bot.time.timeOfDay
    if (typeof t === 'number' && t >= 13000 && t < 23000) notes.push('night')
  } catch (_) { /* time best-effort */ }
  try {
    const p = bot.entity && bot.entity.position
    if (p && c && c.site && CASTLE_STEPS.has(step)) {
      const d = Math.round(c.blueprintVersion ? castleMod.siteDist(bot, c) : Math.hypot(p.x - c.site.x, p.z - c.site.z))
      if (d > 48) notes.push(`${d} blocks from the castle`)
    }
  } catch (_) { /* place best-effort */ }
  if (notes.length) lines.push(cap(notes.join(', ')))
  return lines.map((line) => require('./castle').say(c?.blueprintVersion, line))
}

function createOrders(box) {
  const { bot, ctx, greet, clearStuck, resetNightStep, startWork, stopOnce, doSetBrain } = box
  function bindCastleHome() {
    if (ctx.home?.kind !== 'castle') return
    const home = ctx.home
    const index = require('./fleet-castle').memberIndex(bot)
    if (home.memberIndex !== index) {
      home.memberIndex = index
      // Saved bed coordinates can belong to a prior fleet slot.
      if (home.bedA && !bedsMod.cellsOf(home).a.foot.equals(home.bedA)) {
        delete home.bedA
        delete home.sleptA
      }
    }
    require('./behaviours/stockpile').bindCastleChest(bot, ctx)
  }
  function cancelHouseOrder() {
    const home = ctx.home
    if (!home?.ownerRequestedBuild && !home?.ownerBuildRetryAt) return false
    delete home.ownerRequestedBuild
    delete home.ownerBuildRetryAt
    return true
  }
  // tpd1: feet height over column (x,z) for an explicit flat anchor — the
  // highest solid block walking down from our own y + SCAN_UP; nothing
  // solid within 64 below falls back to our own feet. null = unloaded.
  function surfaceFeet(x, z) {
    const by = Math.floor(bot.entity && bot.entity.position ? bot.entity.position.y : 64)
    try {
      for (let y = by + flatMod.SCAN_UP; y >= by - 64; y--) {
        const b = bot.blockAt(new Vec3(x, y, z))
        if (!b) return null
        if (b.boundingBox === 'block') return y + 1
      }
    } catch (_) { return null }
    return by
  }
  function squareLoaded(cx, cz, r) {
    return flatMod.squareLoaded(bot, cx, cz, r, Math.floor(bot.entity && bot.entity.position ? bot.entity.position.y : 64))
  }
  const orders = {
    setFollow: (name) => {
      if (name && box.swarmHelper) return flatMod.SWARM_HELPER_LINE // tpd1: refused, nothing changes; stop ('') passes
      require('./behaviours/food-recovery').invalidate(ctx)
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) }
      require('./behaviours/patch').cancel(bot, ctx)
      require('./behaviours/demolish').cancel(bot, ctx)
      deforest.cancel(bot, ctx)
      ctx.flat = null
      ctx.inShelter = false
      homeMod.releaseMeet(bot, ctx) // inside: the exit legs run before the first follow path (jr2.3)
      ctx.gocastle = null
      const real = resolvePlayer(bot, name)
      box.followName = real
      try { ctx.followName = real || null } catch (_) { /* follow best-effort */ }
      try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      const seenEntry = worker.players(bot)[real]
      const seen = !real || (seenEntry && seenEntry.entity)
      if (!real || seen) ctx.work = false
      ctx.lastGoalKey = ''
      ctx.lead = null
      ctx.leadTargetGone = 0
      if (real) ctx.paused = false
    },
    // Work mode (epic rw4): autonomous goal steps until follow me / stop.
    work: (next) => {
      // qxql.92: a later farm or castle order ends the house order's priority.
      if (next === 'farm' || next === 'castle') {
        if (cancelHouseOrder()) {
          if (ctx.buildCellsInFlight && typeof bot.stopBuild === 'function') {
            try { bot.stopBuild().catch(() => { /* builder's deadline still applies */ }) } catch (_) { /* best-effort stop */ }
          }
        }
        if (next === 'farm' && ctx.farmBuild) delete ctx.farmBuild.deferredForCastle
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      return startWork(next) // a swarm helper's refusal line, else undefined
    },
    // Home site (epic rw4.4): 'build here' and spawn adoption replace the
    // site. Fail counts reset with it — a new origin is a new plan — but
    // given-up cells ride a same-site swap (ipn.10, ybt mirror): a fresh
    // adopt object at the same site keeps the skips. The facts text
    // (home none->site) re-decides.
    home: () => ctx.home || null,
    setHome: (home, opts) => {
      // A standing meet releases against the OLD house first: the exit legs
      // run against the pinned order.home, and the shelter refresh lands in
      // startWork's release right after (revmux 01 core-1). No meet: no-op.
      homeMod.releaseMeet(bot, ctx)
      // Same-site bed claims ride across the swap (idkcraft-ybt): a fresh
      // adopt object at the same site would otherwise drop sleptA until the
      // next sleep. A new site keeps its dropped claims (new bedrooms).
      try { if (home) bedsMod.migrateClaims(ctx.home, home) } catch (_) { /* claims best-effort */ }
      // Same-site skips ride too (ipn.10): indices belong to the site's
      // plan, so only a same site AND version keeps them. An explicit
      // 'build here' (opts.fresh, revmux 01 core-4) re-verdicts even
      // same-site: the owner may have fixed the terrain, so given-up cells
      // re-probe instead of fossilizing.
      const fresh = !!(opts && opts.fresh)
      let keepSkip = []
      try {
        const a = ctx.home
        if (!fresh && a && home && a.site && home.site && a.site.x === home.site.x && a.site.y === home.site.y && a.site.z === home.site.z && (a.v || 1) === (home.v || 1) && Array.isArray(ctx.buildSkip)) keepSkip = ctx.buildSkip.filter((n) => typeof n === 'number')
      } catch (_) { keepSkip = [] }
      let keepAt = {}
      try {
        const at = ctx.buildSkipAt
        if (keepSkip.length && at && typeof at === 'object') {
          for (const n of keepSkip) {
            if (typeof at[n] === 'number') keepAt[n] = at[n]
          }
        }
      } catch (_) { keepAt = {} }
      ctx.home = home || null; ctx.inShelter = false; ctx.buildSkip = keepSkip; ctx.buildSkipAt = keepAt; if (!keepSkip.length) ctx.buildSkipRetry = null; ctx.buildFails = 0; ctx.buildFailIdx = -1; ctx.buildGoalIdx = -1; ctx.buildFarIdx = -1; try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      try { taskMod.resetTask(ctx) } catch (_) { /* task reset best-effort */ }
    },
    // Adopt a residence without resetting the lighthouse executor.
    shelveCastle: (st) => {
      ctx.castleShelf = st
      return memory.save(bot, ctx)
    },
    // Castle project (g0z.3): a new order or 'castle forget' (null). The
    // executor's per-site scratch resets with it; null persists as a drop.
    setCastle: (st) => {
      // h0lo.74: a lighthouse order shelves a complete castle (data untouched);
      // dropping the lighthouse (forget/done) brings the castle back.
      const bp = require('./castle')
      const cur = ctx.castle
      let swap = false
      if (st && cur && cur !== st && bp.isLighthouse(st.blueprintVersion) && bp.shelvable(cur) && !ctx.castleShelf) { ctx.castleShelf = cur; swap = true }
      else if (!st && ctx.castleShelf && cur && bp.isLighthouse(cur.blueprintVersion)) { st = ctx.castleShelf; ctx.castleShelf = null; swap = true }
      if (st?.fleetId && st.fleetId !== ctx.castle?.fleetId && ctx.farmBuild) {
        ctx.farmBuild.deferredForCastle = st.fleetId
      }
      ctx.castle = st || null
      stopDeferredFarmBuilder(bot, ctx)
      ctx.gocastle = null
      ctx.castleCursor = 0; ctx.castleNearIdx = null; ctx.castleScanKey = null; ctx.castleScanAt = 0; ctx.castleFails = null; ctx.castleCell = null; ctx.castleFar = null; ctx.castleGoalIdx = -1; ctx.castleSelfOcc = null; ctx.castleRedig = null; ctx.castleWord = null; ctx.castlePrepSaid = false; ctx.castlePrep = null
      if (swap || (st?.remodelFrom && cur?.blueprintVersion === st.remodelFrom)) { ctx.castleTouched = null; ctx.castleLaidSince = 0; ctx.castleNotBuiltSince = 0; ctx.castleHandBack = false } // h0lo.74: idx-keyed completion state is per project
      try { if (ctx.stepFail && typeof ctx.stepFail === 'object') delete ctx.stepFail.castle } catch (_) { /* hold best-effort */ }
      let saved = false
      try { saved = memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      try { taskMod.resetTask(ctx) } catch (_) { /* task reset best-effort */ }
      return saved
    },
    // Disk memory (idkcraft-hlk): explicit seams for load-before-adopt and
    // save-on-exit; the periodic tick save covers the rest.
    loadMemory: () => { try { return memory.restore(bot, ctx) } catch (_) { return null } },
    saveMemory: () => { try { return memory.save(bot, ctx) } catch (_) { return false } },
    // a5xy: a solved chooser need clears the watchdog's task parks (never an owner park).
    // Auto (watchdog) parks only: a day latch (auto:false) holds till the day turns or the owner speaks.
    clearTaskParks: () => {
      try {
        let changed = false
        for (const rec of [ctx.castle, ctx.home]) {
          if (rec && rec.taskPark && rec.taskPark.auto === true) { rec.taskPark = null; rec.parked = false; changed = true }
        }
        if (!changed) return false
        taskMod.resetTask(ctx)
        memory.save(bot, ctx)
        return true
      } catch (_) { return false }
    },
    // vewo.8: the flat job a deploy interrupted resumes on the same square,
    // owner online or not; the relay path skips the sight checks, and the
    // main bot (strip 0) re-announces it so helpers adopt the one square.
    resumeFlat: () => {
      const s = ctx.flatSaved
      ctx.flatSaved = null
      if (!s || (ctx.flat && !ctx.flat.parked)) return null
      const line = orders.setFlat({ radius: s.r, cx: s.cx, cz: s.cz, explicit: true, relay: true, feet: s.yTop - flatMod.SCAN_UP, level: s.level, by: s.by })
      console.log(`flat restore anchor=${s.cx},${s.cz} r=${s.r} reply=${line}`)
      return line
    },
    stop: () => {
      if (cancelHouseOrder()) {
        taskMod.resetTask(ctx, 'stop')
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      require('./behaviours/patch').cancel(bot, ctx)
      require('./behaviours/demolish').cancel(bot, ctx)
      deforest.cancel(bot, ctx)
      require('./behaviours/food-recovery').invalidate(ctx)
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) }
      // ctx.flat survives stop as a parked episode: the next `flat` resumes
      // it instead of re-scanning (w52 resumable job). The parked flag (not
      // just paused) gates the dispatch, so an unrelated order that unparks
      // the body cannot resurrect the job on its own (core-1).
      if (ctx.flat) ctx.flat.parked = true
      ctx.paused = true
      ctx.work = false
      ctx.lead = null
      ctx.leadTargetGone = 0
      ctx.gocastle = null
      stopOnce()
    },
    // Suspend only the previous bring while a replacement is being planned.
    // Keep work, shelter, follow and parked-flat state exactly as they were.
    prepareBring: () => {
      clearPendingSearch(ctx)
      if (ctx.bring) {
        metrics.bring.inc({ outcome: 'cancelled', kind: ctx.bring.kind || 'block' })
        ctx.bring = null
        bringMod.clearSearchLeg(ctx)
        clearStuck()
        stopOnce()
      }
    },
    setLead: (order) => { require('./behaviours/food-recovery').invalidate(ctx); clearStuck(); resetNightStep(); ctx.gocastle = null; homeMod.releaseMeet(bot, ctx); ctx.lead = order; ctx.leadTargetGone = 0; ctx.paused = false; if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) } },
    clearLead: (player) => {
      // A pending far search dies with the asker (or with the bot, when no
      // player is named) — never with an unrelated player logging off.
      if (!player || (ctx.pendingSearch && ctx.pendingSearch.by === player.username)) clearPendingSearch(ctx)
      const targetName = box.followName || (ctx.lead && ctx.lead.by)
      if (player && targetName && player.username && player.username !== targetName) return
      if (ctx.lead && !player) bot.chat('following you again')
      clearStuck()
      ctx.lead = null
      ctx.leadTargetGone = 0
    },
    getLead: () => ctx.lead,
    cancelGreet: () => { try { greet.cancel(bot) } catch (_) { /* sneak best-effort */ } },
    noteDeath: () => { try { ctx.deaths = (ctx.deaths || 0) + 1 } catch (_) { /* counter best-effort */ } },
    getFollowName: () => box.followName,
    getBrainEngine: () => box.brainEngine,
    setBrain: (b, label) => { doSetBrain(b, label) },
    // Autonomous toggle (dxl): chat lives until container restart, the
    // permanent default is the BOT_AUTONOMOUS env (owner sets it).
    setAutonomous: (on) => {
      ctx.autonomous = !!on
      box.autonomousOverride = !!on
      metrics.autonomous.set(ctx.autonomous ? 1 : 0)
      if (!on) return 'autonomous off'
      let r = 'autonomous on — stays without players until restart (permanent: BOT_AUTONOMOUS env)'
      if (box.brainEngine === 'jev') {
        r += ' — brain is jev now, off without players'
      }
      return r
    },
    // Bring-me order creation: find + tool checks answer in this tick (like
    // find-me); the behaviour only walks, digs, returns and tosses.
    // Share (idkcraft-ah9): hand over everything carried except tools,
    // weapons, armour and the 32-block pillar reserve. Same body slot as
    // bring (priority, stop, metrics) with kind 'share'; the behaviour
    // walks to the speaker and tosses, like the bring return.
    setShare: ({ by }) => {
      if (require('./behaviours/share-retreat').busy(ctx)) return 'I am already handing over a share'
      clearPendingSearch(ctx)
      resetNightStep()
      ctx.gocastle = null
      let items = []
      try {
        items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []
      } catch (_) { items = [] }
      const plan = bringMod.sharePlan(items)
      if (plan.length === 0) return 'nothing to share'
      homeMod.releaseMeet(bot, ctx) // inside: the exit legs run before the return walk (jr2.3)
      if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
      ctx.unseenTicks = 0
      ctx.resumeWork = false
      clearStuck()
      ctx.bring = {
        kind: 'share', name: 'share', by, phase: 'return',
        items: plan, saidWaiting: false, announced: true,
      }
      ctx.paused = false
      return null
    },
    setBring: ({ name, want, by, craftFirst, chestFirst, itemVariants }) => {
      clearPendingSearch(ctx)
      resetNightStep()
      ctx.gocastle = null
      if (bringMod.isFoodRequest(name)) {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        const n = want || bringMod.WANT_FOOD
        const have = bringMod.findEdible(bot)
        if (have) {
          const give = Math.min(have.count, n)
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.bring = {
            kind: 'food', name: 'food', want: n, by, drop: have.name, have: give,
            phase: 'return', saidWaiting: false, announced: true,
          }
          ctx.paused = false
          return `coming with ${give} ${have.name}`
        }
        clearStuck()
        homeMod.releaseMeet(bot, ctx)
        ctx.bring = {
          kind: 'food', name: 'food', want: n, by, drop: null, have: 0,
          phase: bringMod.openPhase(ctx), announced: false, animal: null,
        }
        ctx.paused = false
        return 'looking for animals'
      }
      // Item ladder (did.1): the pack first — the bot may already hold what
      // the player wants, even when the world holds no such block. A short
      // pack still falls through for diggable names: the block path tops up
      // from the chest and mines the rest, as before.
      // Self acquisition can supply the variants usable by the castle.
      const resolved = itemVariants ? { family: name, names: itemVariants } : bringMod.resolveItem(bot, name)
      const need = want || bringMod.WANT_ORE
      const plan = resolved ? bringMod.planItemGive(bot, resolved, need) : null
      const worldFallback = resolved ? bringMod.canBringName(bot, name) : false
      // 8hpy.1: a self acquire tries the craft rung first, for the whole want
      // (craftCount); no plan = refusal, the caller tries its next resolver.
      // 8hpy.1: a self acquire tries the chests first (any chest, shared
      // store): the chest rung runs when pickChest names one that may hold it.
      if (chestFirst) {
        const o0 = { names: resolved ? resolved.names : [], wants: (n) => !!resolved && resolved.names.includes(n), peerChests: true }
        if (!resolved || !bringMod.pickChest(bot, ctx, o0)) return `no chest with ${name}`
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        ctx.bring = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
          phase: 'chestfetch', announced: true, wants: o0.wants, peerChests: true,
        }
        ctx.paused = false
        return `checking chests for ${resolved.family}`
      }
      if (craftFirst) {
        const cPlan = resolved ? craftanyMod.planCraft(bot, ctx, bringMod.orderCraftNames(resolved.names), need) : { ok: false }
        if (!cPlan.ok) return cPlan.line || `${name}: 0 known recipes`
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        ctx.craftany = null
        ctx.bring = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
          phase: 'craft', announced: true, craftTarget: cPlan.target, craftCount: need,
        }
        ctx.paused = false
        return `crafting ${need} ${cPlan.target}`
      }
      const openPackOrder = () => {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        homeMod.releaseMeet(bot, ctx)
        ctx.bring = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: plan.items, drop: plan.items[0].name, have: plan.have,
          phase: 'return', saidWaiting: false, announced: true,
        }
        ctx.paused = false
        const desc = plan.items.map((i) => `${i.count} ${i.name}`).join(', ')
        return plan.have >= need ? `coming with ${desc}` : `only ${desc}, coming`
      }
      // A short wool pack falls through to the chest and mob rungs instead
      // of giving partial (did.3): toWoolHunt counts the pack stock toward
      // the want, and the sheep top it up. An item covered by recipe fallback
      // (vf8e.24 / gayf) falls through to gather/craft the remaining want.
      const canRecipe = resolved && bringMod.canRecipeFallback(bot, { name: resolved.family, names: resolved.names, want: need, by })
      const mineable = resolved && resolved.names.some((n) => n === 'cobblestone' || n === 'stone') // h0lo.37: short cobble mines the rest
      if (plan && plan.have > 0 && (plan.have >= need || (!worldFallback && !woolMod.isWoolFamily(resolved) && !canRecipe && !mineable))) return openPackOrder()
      // Orders carry the canonical family name, so 'beds' reads as 'bed'
      // everywhere. The chest rung runs for every name with no diggable world
      // form — including exact block names like white_wool, dirt or torch.
      const keptName = plan && plan.keptOnly ? resolved.family : null
      const hasHomeChest = ctx.home && ctx.home.chest
      if (resolved && !worldFallback && (hasHomeChest || resolved.isTrim)) {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        homeMod.releaseMeet(bot, ctx)
        ctx.bring = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
          phase: 'chestfetch', announced: true, keptName, isTrim: !!resolved.isTrim, trimType: resolved.trimType,
        }
        ctx.paused = false
        return hasHomeChest ? `checking the home chest for ${resolved.family}` : `checking chests for ${resolved.family}`
      }
      // Bucket fill (idkcraft-k2ze): 'bring me water_bucket' with an empty
      // bucket in the pack fills from nearby water instead of refusing
      // with no source. The pack and chest rungs above already ran: the
      // pack holds no fill and the chest none either (or no chest adopted).
      if (resolved && resolved.family === 'water_bucket' && bringMod.hasEmptyBucket(bot)) {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        homeMod.releaseMeet(bot, ctx)
        ctx.bring = bringMod.toWaterFill(bot, {
          kind: 'item', name: 'water_bucket', names: ['water_bucket'], want: need, by,
          items: [], drop: 'water_bucket', have: 0,
          phase: 'fill', announced: true,
        })
        ctx.paused = false
        return 'filling a bucket for you'
      }
      // Mob rung (did.3): wool the pack and chest could not fill comes
      // from sheep — after the chest rung, before the block path (wool
      // blocks are never diggable, so the block rung cannot serve wool).
      if (resolved && woolMod.isWoolFamily(resolved)) {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        ctx.bring = bringMod.toWoolHunt(bot, {
          kind: 'item', name: resolved.family, names: resolved.names,
          want: need, by, drop: null, have: 0,
        }, ctx) // h1nl: ctx opens the shears craft phase, else the hunt kills
        ctx.paused = false
        const c = ctx.bring.color
        return c ? `looking for ${c} sheep` : 'looking for sheep'
      }
      // Craft rung (did.2): pack mats plus a recipe beat the block search
      // for names with no diggable form — torch resolves as a block but is
      // never bringable, so without this it dies 'ores and logs only'.
      // Uncraftable names fall through to the block path / honest stub.
      // did.4: a ladder-bringable gap opens a sub-order instead of refusing.
      if (resolved && !worldFallback) {
        const familyPlanks = itemVariants && name === 'planks'
        const cPlan = craftanyMod.planCraft(bot, ctx, bringMod.orderCraftNames(resolved.names), 1)
        // ipn.20: a furnace output ('bring me iron ingot') never crafts
        // (nugget/block recipes): the smelt rung or its honest line.
        const smeltOut = resolved.names.length === 1 && bringMod.smeltingGap([{ name: resolved.names[0] }])
        if (cPlan.ok && !smeltOut) {
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          ctx.craftany = null // a cancelled run must not resume under the new one
          ctx.bring = {
            kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
            items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
            phase: 'craft', announced: true, keptName, craftTarget: cPlan.target,
          }
          ctx.paused = false
          return `making you a ${cPlan.target}`
        }
        const noTable = cPlan.fail === 'no-table' && !smeltOut
        if (cPlan.fail === 'missing' || smeltOut || noTable) {
          // One gap resolver with the tick (bringitem.planGap, ipn.20):
          // smelt gaps first (body-4), then a ladder sub. The order object
          // is built off ctx and only lands when the gap opens, so a
          // refusal never leaves a half order behind.
          const o = {
            kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
            items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
            phase: 'craft', announced: true, keptName,
          }
          // A planks recipe reports one exact log as its gap. With no wood
          // in the pack, a planks gap opens the shared any-log hunt instead.
          const woodless = familyPlanks && !Object.keys(o.packBase).some((n) => /_(log|planks)$/.test(n))
          const planksLine = woodless && cPlan.fail === 'missing' && bringMod.openSubOrder(bot, ctx, o, { name: cPlan.target, need }, cPlan.target)
          if (planksLine) o.craftCount = need
          // h0lo.72: mats but no table — dig the table's wood (the tick's rung), never refuse.
          const tline = noTable && bringMod.openTableSub(bot, ctx, o, cPlan.target)
          const line = planksLine || tline
          const g = line ? { open: true, line } : noTable ? null : bringMod.planGap(bot, ctx, o, cPlan)
          if (g && g.open) {
            if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
            ctx.unseenTicks = 0
            ctx.resumeWork = false
            clearStuck()
            ctx.craftany = null
            ctx.bring = o
            ctx.paused = false
            return g.line
          }
          if (g) o.craftTarget = cPlan.target
          if (g && !bringMod.startAcquire(bot, ctx, o, true)) return g.line
          if (g) { // h0lo.75: a gap the ladder rejects goes to the resolver too
            if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
            ctx.unseenTicks = 0
            ctx.resumeWork = false
            clearStuck()
            ctx.bring = o
            ctx.paused = false
            return o.acqLine
          }
        }
        if (cPlan.fail === 'no-table') return cPlan.line
      }
      // h0lo.37: no chest to check — cobble/stone is mined, never refused or asked of the model.
      if (resolved && !worldFallback) {
        const co = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot), phase: 'craft', announced: true,
        }
        const prev = ctx.bring
        ctx.bring = co // installed first: the pickaxe rung may refuse through ctx.bring
        const cline = bringMod.openCobbleMine(bot, ctx, co)
        if (cline) {
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.paused = false
          if (cline === 'refused') return null // the tool rung already said why
          return cline === true ? 'getting a pickaxe to mine stone' : cline
        }
        ctx.bring = prev
      }
      // Replans with failed ore use the guarded find phase from the start.
      // It applies one skip set to live hits, memory, far shells and search legs.
      const order = ctx.llmOrder
      const failed = order?.feeding && order.by === by && order.bringGoal?.unreachable
      const skip = failed && new Set(failed.filter((f) => f.name === name && f.until > Date.now()).map((f) => f.key))
      if (skip?.size) {
        if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
        ctx.unseenTicks = 0
        ctx.resumeWork = false
        clearStuck()
        homeMod.releaseMeet(bot, ctx)
        ctx.paused = false
        ctx.bring = { kind: 'block', name, want, by, phase: 'find', have: 0, announced: false, skip, skippedBuried: true }
        return `looking for another source of ${name}…`
      }
      const res = findNearest(bot, name)
      if (res === 'unknown' || (resolved && !worldFallback)) {
        if (!resolved) return `unknown item: ${name}`
        // No diggable block, the pack came up short, and no adopted chest:
        // the recipe fallback (6ci5.2) asks the model once for a
        // ladder-runnable acquisition recipe instead of refusing outright;
        // gated (flag/key, no kept tool, no known recipe), else the stub.
        const ro = {
          kind: 'item', name: resolved.family, names: resolved.names, want: need, by,
          items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot), phase: 'recipe', announced: true, keptName,
        }
        // Gate first: the install below (lead drop, unpause, meet release)
        // must never run for a refusal the fallback declines — with the LLM
        // gate off (the prod default) this path stays byte-identical to the
        // old instant refusal. Installed before the fallback fires when open:
        // the late answer (and the alive gate) keys off ctx.bring identity.
        if (bringMod.canRecipeFallback(bot, ro)) {
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.bring = ro
          ctx.paused = false
          if (bringMod.startRecipeFallback(bot, ctx, ro)) {
            return `no recipe for ${resolved.family} — asking how to get it…`
          }
          if (ctx.bring === ro) ctx.bring = null // gate closed late: no half order left behind
        }
        // h0lo.75: no recipe/chest/dig rung answered — the generic resolver acquires it.
        const ao = bringMod.openAcquireOrder(bot, ctx, { name: resolved.family, names: resolved.names, want: need, by })
        if (ao) {
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.bring = ao
          ctx.paused = false
          return ao.acqLine
        }
        return bringMod.itemRefusal(bot, resolved.family, resolved, keptName)
      }
      if (!res) {
        // Sync 48 is empty: the 96/160 shells run sliced across ticks (amb).
        // A null cursor (unreadable world) answers from sync alone — unless
        // an anchor exists, when the order opens and search legs walk (atl.8).
        const search = startFarSearch(bot, name, null, { exposedOnly: true })
        if (search === 'unknown') return `unknown block: ${name}`
        if (!search) {
          if (!bringMod.canSearch(bot, ctx)) {
            // No legs to walk: a short pack still gives instead of refusing.
            if (plan && plan.have > 0) return openPackOrder()
            return `no ${name} within ${loadedSearchRadius(bot)} blocks (loaded area)`
          }
          const ao = bringMod.canBringName(bot, name) ? null : bringMod.openAcquireOrder(bot, ctx, { name, want, by })
          if (!ao && !bringMod.canBringName(bot, name)) return `${name}: no source I know`
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.paused = false
          if (ao) { ctx.bring = ao; return ao.acqLine } // h0lo.75: no 'ores and logs only' gate
          ctx.bring = {
            kind: 'block', name, want, by, phase: bringMod.openPhase(ctx),
            have: 0, announced: false, searchSkipFar: true,
          }
          ctx.paused = false
          return `nothing within 48, searching for ${name}…`
        }
        ctx.pendingSearch = { cursor: search, kind: 'bring', name, want, by }
        return `nothing within 48, widening the search for ${name}…`
      }
      const bp0 = bot.entity && bot.entity.position
      if (res.exposed === false && bp0) {
        // No pickaxe tier, no dig and no walk either (harvest needs the
        // tier for both): refuse synchronously so a short pack still hands
        // over — the deferred verdicts below have no plan in scope
        // (revmux 01 core-3). Order mirrors startBlockOrder + fallback.
        if (bringMod.needsPickaxe(res.name) && !bringMod.hasPickaxe(bot, res.name) && process.env.BOT_BODY !== 'baritone') {
          clearStuck()
          if (plan && plan.have > 0) return openPackOrder()
          return bringMod.tierRefusal(bot, res.name)
        }
        // Buried 48-best (atl.15, jlda.11 early-commit): a diggable dry
        // hit commits below (the !search branch) instead of scanning the
        // far shells for exposed ore — the full verdict cost ~37 s on
        // MINE-10 before the first dig. A gated shaft (no dig in play)
        // or a wet one (the shells may see a dry rival the wet-vs-dry
        // rule walks to) still defers; memory (free) still joins.
        const buried = bringMod.buriedCand(bp0, res, bot)
        let mem = null
        try { mem = bringMod.memoryExposed(bot, ctx, bp0, name, null) } catch (_) { mem = null }
        mem = bringMod.memoryInBudget(mem, buried)
        const search = (buried && !buried.wet) ? null : startFarSearch(bot, name, null, { exposedOnly: true })
        if (search === 'unknown') return `unknown block: ${name}`
        if (!search) {
          // Edge 48 (no shells) or a diggable dry stash (jlda.11
          // early-commit): decide now; a contested pair opens the order
          // in find so the first (awaited) tick asks the model once.
          // A gated shaft with no exposed rival (chv) is no verdict at all:
          // the order opens in find so the legs hunt diggable ground (or
          // refuse honestly with the vein coords when anchorless).
          if (!mem && !buried) {
            if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
            ctx.unseenTicks = 0
            ctx.resumeWork = false
            clearStuck()
            homeMod.releaseMeet(bot, ctx)
            ctx.bring = {
              kind: 'block', name, want, by, phase: bringMod.openPhase(ctx), have: 0, announced: false,
              deepVein: bringMod.deepVeinOf(bp0, res),
            }
            ctx.paused = false
            return `nearest ${name} too deep to dig, looking for a diggable vein…`
          }
          const d = bringMod.decideBringSource(mem, buried)
          if (!d.contested) {
            clearStuck()
            const win = d.pick === 'buried' ? buried : mem
            const rival = d.pick === 'buried' ? mem : buried
            console.log(bringMod.verdictLine(name, mem, buried, d.pick))
            const prevOrder = ctx.bring
            const answer = startBlockOrder(bot, ctx, { name, want, by }, bringMod.choiceRes(win, rival, bp0))
            if (ctx.bring && ctx.bring !== prevOrder) ctx.bring.verdict = bringMod.verdictFacts(mem, buried, d.pick)
            if (!ctx.bring && plan && plan.have > 0) return openPackOrder()
            return answer
          }
          if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
          ctx.unseenTicks = 0
          ctx.resumeWork = false
          clearStuck()
          homeMod.releaseMeet(bot, ctx)
          ctx.bring = { kind: 'block', name, want, by, phase: 'find', have: 0, announced: false }
          ctx.paused = false
          return `comparing open and buried ${name}…`
        }
        ctx.pendingSearch = { cursor: search, kind: 'bring', name, want, by, buried: res }
        return `only buried ${name} within 48, checking further for open ore…`
      }
      clearStuck()
      const prevDirect = ctx.bring
      const answer = startBlockOrder(bot, ctx, { name, want, by }, res)
      if (ctx.bring && ctx.bring !== prevDirect) {
        const only = bp0 ? bringMod.liveExposed(bp0, res) : null
        console.log(bringMod.verdictLine(name, only, null, 'exposed'))
        ctx.bring.verdict = bringMod.verdictFacts(only, null, 'exposed')
      }
      // A refused block order (pickaxe tier) still gives a short pack.
      if (!ctx.bring && plan && plan.have > 0) return openPackOrder()
      return answer
    },
    // Tool order (idkcraft-0jvh): 'make me a stone hoe' / 'craft iron axe'.
    // name is the concrete '<tier>_<tool>' (the chat parser defaulted the
    // tier to stone); resolveItem confirms it is exactly one registry item.
    // A bring-family order with toolName: the pack/chest/craft/gap ladder
    // runs as usual, but the terminal equips instead of tossing and stone
    // gaps dig instead of refusing. Chest-first like other item orders.
    setTool: ({ name, by }) => {
      clearPendingSearch(ctx)
      resetNightStep()
      ctx.gocastle = null
      const resolved = bringMod.resolveItem(bot, name)
      if (!resolved || resolved.names.length !== 1 || !bringMod.isToolName(resolved.names[0])) {
        return `unknown item: ${name}`
      }
      const tool = resolved.names[0]
      if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
      ctx.unseenTicks = 0
      ctx.resumeWork = false
      clearStuck()
      homeMod.releaseMeet(bot, ctx)
      ctx.craftany = null // a cancelled run must not resume under the new one
      const o = {
        kind: 'item', name: tool, names: [tool], want: 1, by,
        items: [], drop: null, have: 0, packBase: bringMod.packCounts(bot),
        phase: 'chestfetch', announced: true, toolName: tool,
      }
      ctx.bring = o
      ctx.paused = false
      if (ctx.home && ctx.home.chest) return `checking the home chest for ${tool}`
      // No adopted chest but a remembered one nearby (0jvh follow-up): stay
      // on the chestfetch rung — it walks there and announces itself.
      // Every other path announces its own line, so nothing to chat here.
      try {
        if (bringMod.nearbyChests(bot, ctx, null).length > 0) return null
      } catch (_) { /* no sightings: open the rung below */ }
      bringMod.ensureTool(bot, ctx, o, tool)
      return null
    },
    demolitionRelay: (username, line) => require('./demolition-swarm').accept(bot, ctx, username, line, () => {
      startWork()
      ctx.comehome = null
      clearGoal(bot, ctx)
    }),
    setDemolish: ({ radius, by, solo }) => {
      if (box.swarmHelper) return flatMod.SWARM_HELPER_LINE
      const swarm = require('./demolition-swarm')
      // gq49: a broadcast order splits over the online V2 fleet; members other
      // than the leader stay silent and keep working until its relay arrives.
      const tile = solo ? null : swarm.tileFor(bot)
      if (tile?.names && tile.i) {
        console.log(`demolish: fleet strip ${tile.i}/${tile.n}, waiting for ${tile.main}`)
        return null
      }
      const pos = worker.players(bot)[by]?.entity?.position
      if (!pos) return "demolish: can't see you"
      // Never silently enlarge a destructive order to flat's minimum.
      if (flatMod.parseRadius(radius) !== radius) return `demolish: radius must be ${flatMod.FLAT_MIN_RADIUS}–${flatMod.FLAT_MAX_RADIUS}`
      const area = require('./demolition').createJob(bot, pos, radius)
      if (!area || !bot.inventory || !bot.entity) return 'demolish: waiting for loaded world'
      startWork()
      ctx.comehome = null
      clearGoal(bot, ctx)
      try { ctx.demolish = swarm.start(bot, ctx, area, tile) } catch { return 'demolition incomplete: coordination unavailable' }
      return `demolishing radius ${radius} at ${area.cx},${area.minY},${area.cz} and above`
    },
    setTidy: ({ radius, by, solo, cx, cz }) => {
      if (box.swarmHelper) return flatMod.SWARM_HELPER_LINE
      if (!Number.isInteger(radius) || radius < 1 || radius > 16) return 'try: tidy 8 (radius 1–16)'
      const pos = worker.players(bot)[by]?.entity?.position
      if (!pos) {
        const { x, z } = bot.entity.position
        return `tidy: stand near me at ${Math.floor(x)},${Math.floor(z)} and say tidy ${radius} to center it on you`
      }
      if ((cx !== undefined || cz !== undefined) && (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cz) ||
          Math.hypot(cx - pos.x, cz - pos.z) > 64)) return 'tidy: give whole x z coordinates within 64 blocks'
      const center = new Vec3(cx ?? Math.floor(pos.x), Math.floor(pos.y), cz ?? Math.floor(pos.z))
      if (!bot.game?.dimension || !squareLoaded(center.x, center.z, radius)) return 'tidy: area not loaded'
      const tidy = require('./behaviours/area-tidy')
      let crew = !solo && require('./tidy-crew').crew(bot, by, center, radius)
      const groupOf = crew ? new Map() : null
      const plan = tidy.plan(bot, ctx, center, radius, groupOf)
      const owned = t => {
        if (!t.group) return crew.owns(groupOf.get(t.pos) || t.pos)
        const [x, z] = t.group.split(',').map(Number)
        return crew.owns({ x, z })
      }
      const slice = crew ? { ...plan, crew, targets: plan.targets.filter(owned) } : plan
      const job = deforest.prepare(bot, center, radius, false, slice)
      const attempted = new Set(plan.targets.map(t => String(t.pos)))
      const maxPasses = crew ? 5 : 4 // one shared first pass, up to four local passes
      let passes = 1, removed = 0, placed = 0, priorSupports = 0
      slice.afterCuts = plan.afterCuts = (cuts, supports) => {
        removed += cuts.cut
        supports += priorSupports
        const jobs = tidy.fills(bot, ctx, plan.area).filter(fill => {
          if (!crew) return true
          fill.crew = crew
          fill.targets = fill.targets.filter(crew.owns)
          return fill.targets.length
        })
        const fillPass = jobs.length > 0
        let remaining = jobs.reduce((n, j) => n + j.targets.length, 0)
        const next = (prev, reason) => {
          if (prev) {
            placed += prev.placed
            remaining -= prev.placed + prev.filled
          }
          if (jobs.length && (!reason || reason === 'done' || reason === 'site or hand changed')) {
            ctx.patch = jobs.shift()
            ctx.patch.queuedDirt = jobs.reduce((n, j) => n + j.targets.length, 0)
            ctx.patch.tidy = next
            return
          }
          if (crew) {
            crew.finish({ removed, placed, supports })
            // Keep the order cancellable through the ordinary ticker. Never
            // schedule detached timers that could resurrect a stopped job.
            ctx.deforest = cuts
            slice.wait = () => {
              const results = crew.poll()
              if (results === null) return
              ctx.deforest = null
              if (!results) {
                ctx.paused = true
                ctx.work = false
                return
              }
              removed = results.reduce((n, r) => n + r.removed, 0)
              placed = results.reduce((n, r) => n + r.placed, 0)
              priorSupports = results.reduce((n, r) => n + (r.slot === crew.slot ? 0 : r.supports), 0)
              crew = null
              if (bot.game?.dimension !== plan.area.dimension || !squareLoaded(center.x, center.z, radius)) {
                ctx.paused = true
                ctx.work = false
                return bot.chat('tidy partial — area unloaded')
              }
              const fresh = tidy.plan(bot, ctx, center, radius)
              for (const t of fresh.targets) {
                if (!attempted.has(String(t.pos))) plan.targets.push(t)
                attempted.add(String(t.pos))
              }
              passes++
              ctx.deforest = deforest.prepare(bot, center, radius, false, { ...fresh, afterCuts: plan.afterCuts })
            }
            return
          }
          const uncleared = plan.targets.filter(t => bot.blockAt(t.pos)?.name === t.name)
          const scan = bot.game?.dimension === plan.area.dimension && squareLoaded(center.x, center.z, radius) &&
            tidy.plan(bot, ctx, center, radius)
          // A completed cap can be the first usable face for the next
          // row of gaps. Re-read from the live world, bounded like cuts.
          if (scan && fillPass && !remaining && reason === 'done') {
            remaining = tidy.fills(bot, ctx, plan.area).reduce((n, j) => n + j.targets.length, 0)
          }
          // Removing an obstruction or a peer's cut can expose another
          // safe layer. Never restart a failed walk or recut a replaced cell.
          if (scan && !supports && passes < maxPasses && (!reason || reason === 'done')) {
            const fresh = scan.targets.filter(t => !attempted.has(String(t.pos)))
            if (fresh.length || remaining) {
              for (const t of fresh) attempted.add(String(t.pos))
              plan.targets.push(...fresh)
              console.log(`tidy rescan pass=${++passes} new=${fresh.length} removed=${removed}`)
              ctx.deforest = deforest.prepare(bot, center, radius, false, { ...scan, targets: fresh, afterCuts: plan.afterCuts })
              return
            }
          }
          const pending = new Set(uncleared.map(t => String(t.pos)))
          if (scan) for (const t of scan.targets) pending.add(String(t.pos))
          const left = pending.size
          const hanging = scan ? scan.hanging.filter(p => !pending.has(String(p))).length : 0
          const detail = !scan ? ', area unloaded' : hanging ? `, ${hanging} hanging logs unverified` : ''
          const protectedCount = scan ? scan.protectedCount : plan.protectedCount
          const noRoute = uncleared.filter(t => t.noColumnPath).length
          ctx.paused = true
          ctx.work = false
          bot.chat(`tidy ${left || supports || remaining || detail || protectedCount ? 'partial' : 'done'} — removed ${removed}, placed ${placed} dirt, ${left} uncleared${noRoute ? ' (' + noRoute + ' no route)' : ''}${detail}, ${protectedCount} protected, ${supports} supports left, ${remaining} dirt remaining${remaining && reason ? ' (' + reason + ')' : ''}`)
        }
        next()
      }
      startWork()
      ctx.comehome = null
      clearGoal(bot, ctx)
      ctx.deforest = job
      if (crew?.slot) return null
      return `tidy: checking ${plan.targets.length} debris and bumps, then filling holes around ${center.x},${center.z}`
    },
    setPatch: ({ radius, by, solo, cx, cz }) => {
      if (box.swarmHelper) return flatMod.SWARM_HELPER_LINE
      const pos = worker.players(bot)[by]?.entity?.position
      if (!pos) return "patch: can't see you"
      if ((cx !== undefined || cz !== undefined) && (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cz) ||
          Math.hypot(cx - pos.x, cz - pos.z) > 64)) return 'patch: give whole x z coordinates within 64 blocks'
      const center = new Vec3(cx ?? Math.floor(pos.x), Math.floor(pos.y), cz ?? Math.floor(pos.z))
      const area = require('./demolition').createJob(bot, center, radius)
      if (!area) return `patch: need a loaded world and radius 1–${flatMod.FLAT_MAX_RADIUS}`
      if (cx !== undefined && !squareLoaded(center.x, center.z, radius)) return 'patch: area not loaded'
      const patch = require('./behaviours/patch')
      const limits = `${patch.MAX_SPAN}x${patch.MAX_SPAN}, up to ${patch.MAX_DEPTH} deep`
      const jobs = require('./behaviours/tidy-ground').jobs(bot, ctx, area)
      if (!jobs.length) return 'patch: no safe holes found' + ` (checked dry, unoccupied pits up to ${limits} and short gaps in raised ground)`
      const count = jobs.reduce((n, j) => n + j.targets.length, 0)
      const covering = jobs.some(j => j.covers.size || j.flatGap)
      startWork()
      ctx.comehome = null
      clearGoal(bot, ctx)
      const crew = solo ? null : require('./tidy-crew').crew(bot, by, center, radius, 'patch')
      require('./patch-order').start(bot, ctx, area, jobs, crew)
      if (crew?.slot) return null
      if (covering) return `patch: ${count} dirt blocks, covering deep pits at ground level only (${limits})`
      return `patch: filling ${count} blocks with dirt`
    },
    setDeforest: ({ radius, by, restartCenter }) => {
      if (box.swarmHelper) return flatMod.SWARM_HELPER_LINE
      if (!Number.isInteger(radius) || radius < 1 || radius > deforest.MAX_RADIUS) return deforest.RADIUS_USAGE
      if (!bot.registry?.blocksByName || !bot.inventory || !bot.entity) return 'deforest: still joining, say it again in a moment'
      // h0lo.69: always accept. An in-flight action lands on its own (the old
      // job's active() goes false); an unseen speaker means the bot's own spot;
      // an unloaded square is walked by the chunk survey.
      const seen = restartCenter || worker.players(bot)[by]?.entity?.position
      const pos = seen || bot.entity.position
      const center = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
      const unloaded = !!restartCenter || radius <= deforest.LOCAL_RADIUS && !flatMod.squareLoaded(bot, center.x, center.z, radius, center.y)
      const job = deforest.prepare(bot, center, radius, unloaded)
      if (typeof job === 'string') return job
      deforest.cancel(bot, ctx)
      startWork()
      ctx.followName = null // also revoke an offline follow remembered but never adopted
      ctx.comehome = null
      ctx.unseenTicks = 0
      clearGoal(bot, ctx)
      job.by = by
      job.world = require('./memory-location').worldDimensionKey(bot)
      ctx.deforest = job
      return `clearing trees in a ${2 * radius + 1}x${2 * radius + 1} square around ${seen ? '' : 'my spot '}${center.x},${center.z}`
    },
    setFlat: ({ radius, by, explicit, cx: atX, cz: atZ, relay, feet: relayFeet, level: relayLevel }) => {
      // tpd1: flat <r> <x> <z> — the given column IS the anchor, so every
      // swarm bot cuts the same square whoever sees the speaker.
      const at = Number.isInteger(atX) && Number.isInteger(atZ)
      // zchb: a helper takes the main bot's relayed square verbatim — no
      // sight checks; a far helper walks there (flat travel phase).
      const tile = flatMod.swarmTile()
      const speakerEntry = by && worker.players(bot)[by]
      const speaker = speakerEntry && speakerEntry.entity && speakerEntry.entity.position ? speakerEntry.entity : null
      // Swarm (lhg2) + multibot (idkcraft-zowe): relative flat requires seeing the
      // speaker so bots never invent remote flat jobs on hills at arbitrary heights.
      // A bare `flat` (or same radius) resume of an episode from inside its square
      // stays legal even when the speaker is out of sight.
      const f = ctx.flat
      const bp = bot.entity && bot.entity.position
      const botInside = f && bp && Math.abs(bp.x - f.cx) <= f.r && Math.abs(bp.z - f.cz) <= f.r
      const isResume = f && botInside && (!explicit || radius === f.r)
      if (!relay && !at && !speaker && !isResume) return `can't see you — come within 48 or /tp ${bot.username} ${by || 'you'}`
      const atFeet = at && !relay ? surfaceFeet(atX, atZ) : null
      if (at && !relay && (atFeet == null || !squareLoaded(atX, atZ, radius))) return `too far to see ${atX},${atZ} — come closer or /tp ${bot.username} ${by || 'you'}`
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      ctx.gocastle = null
      homeMod.releaseMeet(bot, ctx) // inside: the exit legs run before the first flat walk (jr2.3)
      if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
      if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) }
      require('./behaviours/patch').cancel(bot, ctx)
      require('./behaviours/demolish').cancel(bot, ctx)
      // Center: explicit coordinates, the speaker who gave the command, or the
      // bot itself when resuming from inside the square.
      // zchb: level = the speaker's feet level at command time (explicit x z:
      // the walkable-height mode).
      const anchor = (speaker && speaker.position) || (bot.entity && bot.entity.position)
      const level = relay ? relayLevel : (speaker ? flatMod.feetLevel(speaker.position) : null)
      const cx = at ? atX : (anchor ? Math.floor(anchor.x) : 0)
      const cz = at ? atZ : (anchor ? Math.floor(anchor.z) : 0)
      const feet = level != null ? level + 1 : (relay ? relayFeet : (at ? atFeet : Math.floor(anchor ? anchor.y : 64)))
      const yTop = feet + flatMod.SCAN_UP
      // zchb: the main bot (strip 0) relays the one square it resolved —
      // started or resumed — and every helper adopts exactly that.
      const announce = (ep) => { if (tile && tile.i === 0) bot.chat(flatMod.relayLine(ep)) }
      // Any re-flat from inside the running square resumes with its
      // progress (9k4: a stepped-aside retype used to wipe the run); only
      // a new area or an explicit new radius starts over. Bare `flat`
      // (no radius argument) always means "this job".
      // An explicit anchor resumes only the SAME square (review 01): each
      // bot's older episode may sit on its own divergent centre.
      const inside = f && (at ? cx === f.cx && cz === f.cz
        : Math.abs(cx - f.cx) <= f.r && Math.abs(cz - f.cz) <= f.r)
      if (f && inside && (!explicit || radius === f.r)) {
        if (!relay) f.by = by || f.by
        f.travelBest = null // a resumed far walk gets a fresh give-up budget (review 02)
        f.travelStall = 0
        f.parked = false
        ctx.paused = false
        announce(f)
        return flatMod.resumeLine(f)
      }
      ctx.flat = flatMod.startEpisode(cx, cz, radius, yTop, by || 'you', tile, level, (bot && bot.username) || '')
      ctx.unseenTicks = 0
      ctx.resumeWork = false
      ctx.paused = false
      announce(ctx.flat)
      console.log(`flat order anchor=${cx},${cz} r=${radius} level=${level == null ? 'mode' : level}${relay ? ' relay' : ''}`)
      const size = 2 * radius + 1
      if (at) return `scanning ${size}x${size} at ${cx},${cz}${tile ? ` (strip ${tile.i + 1}/${tile.n})` : ''}…`
      const hint = explicit ? '' : ' (flat 48 for a big field)'
      return `scanning ${size}x${size} for holes…${hint}`
    },
    // Explicit reforest order (idkcraft-rd6q): bare `reforest` / `reforest N`
    // run the reforest work step through the deterministic plan executive
    // (installPlan + tick — the `do` precedent, no model call, no API key),
    // so the order never depends on the LLM plan path. Count = repeats
    // (the executive's doneStep decrements); a failed cycle ends the plan
    // honestly, like a model plan. The OWNER_ORDER cancel branch ends it
    // generically (stop / follow / any other owner order).
    setReforest: ({ count, by }) => {
      if (box.swarmHelper) return flatMod.SWARM_HELPER_LINE
      const n = count == null || count === '' ? undefined : Math.floor(Number(count))
      if (n !== undefined && !(n >= 1 && n <= 64)) return 'try: reforest 10'
      // Honest pre-check first (idkcraft-rd6q review): a refusal must not
      // wipe a running go-castle walk or a pending search. Day/pack/castle
      // feasibility stays with the executive (night hold / miss), like the
      // LLM path — no beatable leaves and no banked saplings means the pin
      // could never start (the executive would miss 3 ticks, then fail it).
      let leaves = 0
      let saps = 0
      try { leaves = reforestMod.beatablesNear(bot, reforestMod.REFOREST_RADIUS, null).length } catch (_) { leaves = 0 }
      try { saps = reforestMod.countSaplings(bot) } catch (_) { saps = 0 }
      if (leaves <= 0 && saps <= 0) return 'reforest: 0 leaves, 0 saplings'
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      ctx.gocastle = null
      startWork() // work mode carries the pin (helper already refused above)
      ctx.llmAsk = null // a valid order clears a pending ask first (doPlan precedent)
      const step = { step: 'reforest' }
      if (n !== undefined) step.count = n
      llmOrders.installPlan(bot, ctx, {
        text: n === undefined ? 'reforest' : `reforest ${n}`,
        by: by || 'you',
        ticker: { work: () => startWork() }, // startStep's !work fallback; already working
        explicit: true,
      }, [step], () => {})
      return n === undefined ? 'reforesting…' : `reforesting x${n}…`
    },
    // Explicit farm order (idkcraft-1z1m): bare `farm` / `farm N` runs
    // the farm work step through the deterministic plan executive, like
    // reforest above. Honest pre-check: nothing actionable to grow, water
    // or feed means the pin could never start, so refuse instead.
    setFarm: ({ count, by }) => {
      const farmMod = require('./behaviours/farm')
      const n = count == null || count === '' ? undefined : Math.floor(Number(count))
      if (n !== undefined && !(n >= 1 && n <= 64)) return 'try: farm 10'
      let ready = false
      try { ready = farmMod.workReady(bot, ctx) } catch (_) { ready = false }
      if (!ready) return 'no wheat to tend and no sheep nearby'
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      ctx.gocastle = null
      startWork() // work mode carries the pin (helper already refused above)
      ctx.llmAsk = null // a valid order clears a pending ask first (doPlan precedent)
      const step = { step: 'farm' }
      if (n !== undefined) step.count = n
      llmOrders.installPlan(bot, ctx, {
        text: n === undefined ? 'farm' : `farm ${n}`,
        by: by || 'you',
        ticker: { work: () => startWork() }, // startStep's !work fallback; already working
        explicit: true,
      }, [step], () => {})
      return n === undefined ? 'farming…' : `farming x${n}…`
    },
    // 'Come home' order (jr2.3): drop follow/work and wait in the common
    // room until countermanded. Refuses honestly without a built home
    // (adopting a standing house first, like the work tick); a repeat
    // re-arms fresh, so stop/retype can never hang the phase.
    setComehome: ({ by }) => {
      let home = ctx.home
      if (!home || !home.site) {
        let found = null
        try { found = goal.adoptHome(bot) } catch (_) { found = null }
        if (!found) return 'no home yet — say build here'
        home = found
      }
      // A stale unbuilt flag (adopted mid-build or mid-repair, then finished
      // without the build step ever flipping it) re-validates against THIS
      // site's plan, silently: adopting here would announce the wrong house
      // when 'build here' just moved. Skips never count (idkcraft-vmzq.10):
      // a hole-y house refuses like any unfinished one.
      if (!home.built) {
        let complete = false
        try {
          complete = buildMod.isComplete(bot, home)
        } catch (_) { complete = false }
        if (!complete) return 'home not built yet — say go work'
        home.built = true; delete home.ownerRequestedBuild
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      if (home !== ctx.home) {
        ctx.home = home; ctx.buildSkip = []; ctx.buildSkipAt = {}; ctx.buildSkipRetry = null; ctx.buildBatchStrikes = {}; ctx.buildBatchOff = 0; ctx.buildFails = 0; ctx.buildFailIdx = -1; ctx.buildGoalIdx = -1; ctx.buildFarIdx = -1
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) }
      if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
      if (ctx.flat) ctx.flat.parked = true
      // A mode change away from follow revokes the held order with its disk
      // copy (startWork precedent): a restart must not resurrect a follow
      // the owner cancelled for the meet.
      const held = box.followName
      box.followName = ''
      if (held) {
        try { ctx.followName = null } catch (_) { /* follow best-effort */ }
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      ctx.work = false
      ctx.paused = false
      ctx.unseenTicks = 0
      ctx.resumeWork = false
      ctx.lastGoalKey = ''
      ctx.stepStatus = 'running'
      let inside = false
      try { inside = homeMod.isInside(bot, ctx.home) } catch (_) { inside = false }
      const prior = ctx.comehome
      ctx.gocastle = null
      ctx.comehome = homeMod.startMeet(by, inside, home)
      // Re-ordered mid-exit after 'build here' swapped the house: the fresh
      // order keeps exiting the pinned old house, then reseeks the current
      // home instead of releasing — a fresh walk from inside the old walls
      // would plan through them (revmux 01 core-1).
      if (prior && prior.exiting && prior.home && !inside) {
        ctx.comehome.exiting = true
        ctx.comehome.phase = 'open'
        ctx.comehome.home = prior.home
        ctx.comehome.reseek = true
        ctx.comehome.settle = false
        ctx.inShelter = true
      }
      return 'coming home'
    },
    // 'Go castle' order (idkcraft-3qia): walk to the castle entrance and hold there.
    setGocastle: ({ by }) => {
      const st = ctx.castle
      if (!st || !st.site) return 'no castle yet — say build castle'
      clearPendingSearch(ctx)
      clearStuck()
      resetNightStep()
      if (!ctx.comehome && homeMod.isInside(bot, ctx.home)) {
        ctx.comehome = homeMod.startMeet(by, true, ctx.home)
      }
      homeMod.releaseMeet(bot, ctx)
      if (!(ctx.comehome && ctx.comehome.exiting)) ctx.comehome = null
      if (ctx.bring) { metrics.bring.inc({ outcome: 'cancelled', kind: (ctx.bring && ctx.bring.kind) || 'block' }); ctx.bring = null; bringMod.clearSearchLeg(ctx) }
      if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
      if (ctx.flat) ctx.flat.parked = true
      const held = box.followName
      box.followName = ''
      if (held) {
        try { ctx.followName = null } catch (_) { /* follow best-effort */ }
        try { memory.save(bot, ctx) } catch (_) { /* memory best-effort */ }
      }
      ctx.work = false
      ctx.paused = false
      ctx.unseenTicks = 0
      ctx.resumeWork = false
      ctx.lastGoalKey = ''
      ctx.stepStatus = 'running'
      ctx.gocastle = {
        by: by || 'you',
        castle: st,
        phase: 'walk',
        stalls: 0,
        fails: 0,
        lastPos: null,
      }
      return require('./castle').say(st.blueprintVersion, 'going to castle')
    },
    status: () => {
      // The old internal dump stays in the log for debugging.
      try { console.log(`status diag: ${taskMod.diagnose(bot, ctx)}`) } catch (_) { /* log best-effort */ }
      if (ctx.demolish) return require('./behaviours/demolish').report(bot, ctx.demolish)
      for (const l of statusLines(bot, ctx, box.followName)) bot.chat(clipStatus(l))
    },
    // Residence switch (g0z.29): every tick (and once after the memory
    // restore) — idempotent, so the restart migration of a castle completed
    // by an earlier image, the completion tick and a forget all land here.
    // Waits while a place/sleep/chest/window op is in flight; the next free
    // tick switches. Returns true when it switched.
    selectResidence: () => {
      const want = residence.wanted(ctx)
      if (want === undefined && ctx.home?.kind !== 'castle') return false
      const busy = goal.opInFlight(ctx) || ctx.placeInFlight || ctx.sleepInFlight || ctx.bedsWithdrawInFlight ||
        (ctx.bring && ctx.bring.chestInFlight) || bot.isSleeping
      if (busy) return false
      if (want === undefined) { bindCastleHome(); return false }
      const label = (h) => (h && h.site ? `${h.kind || (h.v === 2 ? 'house' : 'hut')}@${h.site.x},${h.site.y},${h.site.z}` : 'none')
      console.log(`residence ${label(ctx.home)} -> ${label(want)}`)
      if (ctx.home && ctx.home.kind !== 'castle') ctx.hutHome = ctx.home
      if (want && want.kind === 'castle' && (ctx.castleShelf || ctx.castle)) (ctx.castleShelf || ctx.castle).residence = true // saved by setHome below
      // Home-keyed caches: the night step (gohome/stay/shelter), beds,
      // light and stockpile scratch, home-text fail holds; setHome does
      // the build skips/fails, the meet, the task goal and the save.
      resetNightStep()
      const noWool = ctx.beds && ctx.beds.noWool
      ctx.beds = noWool ? { noWool } : null
      ctx.lightSkip = []; ctx.lightSkipKey = null; ctx.lightFails = 0; ctx.lightFailIdx = -1; ctx.lightGoalIdx = -1; ctx.lightLineDone = false; ctx.lightPlaced = 0
      ctx.stockpileHomeLatch = null; ctx.stockpileFar = null; ctx.chestFull = false; ctx.chestFullAt = null; ctx.chestErrorAt = null; ctx.chestNoSpotAt = null
      try {
        if (ctx.stepFail && typeof ctx.stepFail === 'object') {
          for (const k of HOME_STEPS) delete ctx.stepFail[k]
        }
      } catch (_) { /* holds best-effort */ }
      orders.setHome(want, { fresh: true })
      bindCastleHome()
      return true
    },
  }
  // Some bring requests try several sources before refusing. Only an
  // installed order supersedes demolition, including during an awaited dig.
  for (const [method, slot] of Object.entries({
    setComehome: 'comehome', setGocastle: 'gocastle', setLead: 'lead',
    setShare: 'bring', setBring: 'bring', setTool: 'bring',
  })) {
    const set = orders[method]
    orders[method] = arg => {
      const previous = ctx[slot]
      const reply = set(arg)
      if (ctx.demolish && ctx[slot] && ctx[slot] !== previous) require('./behaviours/demolish').cancel(bot, ctx)
      return reply
    }
  }
  return orders
}

// Steps whose fail holds name the home (goal.js stepFail): a new residence
// re-earns them.
const HOME_STEPS = ['stay', 'gohome', 'shelter', 'build', 'beds', 'light', 'stockpile', 'craft']

module.exports = { createOrders, statusLines }
