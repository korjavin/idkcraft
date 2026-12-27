'use strict'

// Player chat + far-search handover (idkcraft-6x7.1): mechanically moved from
// index.js — handleChat, the pending-search slicer, block-order/find answers.
const { stubBrain, hybridBrain, jevBrain, JEV_ENDPOINT, brainTimeoutMs, layaUrl, LAYA_URL_DEFAULT, plannerName } = require('./brain')
const { resolvePlayer } = require('./perception')
const { findNearest, loadedSearchRadius, startFarSearch, stepFarSearch } = require('./behaviours/scout')
const { helpReply, lookupCommand, detailLine } = require('./commands')
const goal = require('./goal')
const siteMod = require('./site')
const bringMod = require('./behaviours/bring')
const deforest = require('./behaviours/deforest')
const flatMod = require('./behaviours/flat')
const homeMod = require('./behaviours/home')
const { denyReason } = require('./behaviours/util')
const blueprint = require('./castle')
const stepMod = require('./step')
const worker = require('./worker')
const castleMod = require('./behaviours/castle')
const fleet = require('./fleet-castle')
const farm = require('./fleet-farm')
const fleetStarter = require('./fleet-starter')
const memory = require('./memory')
const taskMod = require('./task')
const llmOrders = require('./llm-orders')
const { pushOrderLog } = require('./situation')
const Vec3 = require('vec3')

// Targets declined as too deep, held per player for an explicit 'lead
// anyway'. Overwritten by the next deep decline, cleared on use.
const deepOffers = new Map()
// A target more than this far below the requesting player is announced, not
// led to: walking the player down to buried ore is how prod fell to death.
const DEEP_WARN_DROP = 8
// A 'build here' speaker farther than this is last-known, not live
// (idkcraft-vmzq.12): the server stops sending entity position updates
// past tracking range, and the prod shore site was founded on such a
// stale reading (~150 blocks from the bot). Refused like unseen.
const BUILD_HERE_RANGE = 64

// Wet-commit guard (revmux 02 core-1): the same 'submerged' predicate the
// bring loop applies — the ore cell itself for exposed targets, the dig
// column for buried ones. Unknown cells read dry (proof rule).
function resSubmerged(bot, ctx, res) {
  try {
    const rp = res && res.position
    if (!rp || typeof rp.x !== 'number') return false
    const blk = bot.blockAt && bot.blockAt(rp)
    if (blk && denyReason(bot, blk, ctx) === 'submerged') return true
    if (res.exposed === false) {
      const bp = bot.entity && bot.entity.position
      if (!bp || typeof bp.x !== 'number') return false
      const cand = bringMod.buriedCand(bp, res, bot)
      return !!cand && !!cand.wet
    }
    return false
  } catch (_) { return false }
}

// Shared block-order creation (amb): sync setBring and far-search
// completion build the same order and announce the honest distance.
function startBlockOrder(bot, ctx, { name, want, by, self }, res) {
  if (!bringMod.isBringable(res.name)) { // h0lo.75: no dig form for it — the generic resolver acquires it
    const ao = bringMod.openAcquireOrder(bot, ctx, { name: res.name, want, by, self })
    if (!ao) return `${res.name}: no source I know`
    ctx.bring = ao
    ctx.paused = false
    return ao.acqLine
  }
  // V2 prepares the required tool in the bring executor before digging.
  if (process.env.BOT_BODY !== 'baritone' && bringMod.needsPickaxe(res.name) && !bringMod.hasPickaxe(bot, res.name)) {
    return bringMod.tierRefusal(bot, res.name)
  }
  // The chat-time commit bypassed the bring-loop submerged skips — a wet
  // nearest vein committed phase 'walk' and the bot dived before any skip
  // ran. A wet res opens in 'find' instead so the loop picks the next
  // candidate (or refuses honestly when nothing dry exists). The wet cell
  // is pre-seeded into o.skip (revmux 03 core-1/body-1): the find
  // pre-check only sees water at the cell or +1, so a buried vein under a
  // water column — or a grafted far-cache hit — would otherwise re-commit
  // to the same wet cell one tick later. sawSubmerged fronts the honest
  // refusal when the seeded skip empties the find.
  if (resSubmerged(bot, ctx, res)) {
    homeMod.releaseMeet(bot, ctx)
    if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
    ctx.gocastle = null
    ctx.unseenTicks = 0
    ctx.resumeWork = false
    ctx.bring = {
      kind: 'block', name, want, by, phase: 'find', have: 0, announced: false,
      ...(self ? { self: true } : {}),
      skip: new Set([bringMod.skipKey(res.position)]), sawSubmerged: true,
    }
    ctx.paused = false
    return `nearest ${res.name} is underwater, checking for a dry one…`
  }
  homeMod.releaseMeet(bot, ctx) // inside: the exit legs run before the fetch walk (jr2.3)
  if (ctx.lead) { ctx.lead = null; ctx.leadTargetGone = 0 }
  ctx.gocastle = null
  // A fresh explicit order restarts homing math (a tripped counter would
  // starve the order) and supersedes a pending spawn work-resume (which
  // would otherwise cancel the order on the next sighted tick).
  ctx.unseenTicks = 0
  ctx.resumeWork = false
  ctx.bring = {
    kind: 'block', name, want, by, block: res.name, drop: bringMod.dropFor(res.name),
    pos: res.position, phase: 'walk', stalls: 0, lastPos: null,
    have: 0, announced: true, exposed: res.exposed !== false,
    ...(self ? { self: true } : {}),
  }
  if (res.far === true) ctx.bring.far = true // memory target: unloaded is not gone
  ctx.paused = false
  return bringMod.goingForLine(want, res)
}

// Shared found-answer (amb): sync find-me and far-search completion lead to
// the hit or warn about depth the same way.
function answerFound(bot, ticker, playerName, refY, res) {
  const down = refY != null ? Math.round(refY - res.position.y) : 0
  if (down > DEEP_WARN_DROP) {
    bot.chat(`${res.name} is ${down} blocks down, dig carefully`)
    deepOffers.set(playerName, { name: res.name, pos: res.position, distance: res.distance })
  } else {
    bot.chat(`leading you to ${res.name}, ${res.distance} blocks, follow me`)
    if (ticker && typeof ticker.setLead === 'function') ticker.setLead({ name: res.name, pos: res.position, by: playerName, lastProgressAt: Date.now() })
  }
}

// One pending far search (amb), advanced once per tick: the 96/160 shells
// sliced to the per-tick CPU budget. Completion chats the answer (find) or
// opens the order (bring); a newer request replaces a stale one. Slices
// pause while hostiles are near (last tick's snapshot): search must not
// stall the fight reflexes. A negative names the cursor's own edge — the
// radius actually scanned, not a re-probe that may have drifted.
async function advancePendingSearch(bot, ticker, ctx) {
  if (ctx) memory.syncFleetCastle(bot, ctx)
  // Start the visit after handback, including a tower retired while
  // offline. Fleet sync hides unavailable memberships until verified.
  const st = ctx?.castle
  if (st?.adopted && st.pendingMaintenance && blueprint.shelvable(st) &&
      !ctx.placeInFlight && !ctx.digInFlight && (!st.fleetProject || fleet.isCurrent(bot, st))) {
    const repair = st.pendingMaintenance === 'repair'
    if (repair) castleMod.reopenRepairs(bot, ctx, st, false)
    castleMod.manualTidy(st, true, repair, !st.fleetProject || fleet.memberIndex(bot) === 0, bot.time?.timeOfDay)
    castleMod.clearRepairYield(ctx)
    ctx.tidyLegMs = 0
    st.parked = false
    st.visitedAt = 0
    delete st.pendingMaintenance
    ctx.ordersTicker?.saveMemory?.()
  }
  const p = ctx && ctx.pendingSearch
  if (!p || p.deciding) return
  if (p.kind === 'farm') {
    if (Date.now() > p.until || fleet.role(bot) !== 'member') {
      clearPendingSearch(ctx)
      bot.chat('farm: repeat build farm near a fleet member')
      return
    }
    try {
      const at = farm.order(bot, p.by)
      if (at) {
        clearPendingSearch(ctx)
        startFarm(bot, ctx.ordersTicker, ctx, at, true)
      }
    } catch (_) {
      clearPendingSearch(ctx)
      bot.chat('farm: check shared storage and repeat build farm')
    }
    return
  }
  if (ctx.lastHostileSnap?.count > 0 && !p.ticket) return
  if (p.kind === 'castle') {
    if (p.ticket) {
      try { advanceFleetCastle(bot, ctx, p) } catch (_) {
        clearPendingSearch(ctx)
        bot.chat(blueprint.say(p.version, 'fleet castle storage unavailable; repeat build castle to retry'))
      }
    } else advanceCastleSearch(bot, ctx, p)
    return
  }
  // Bring shells carry the walk gate (atl.22), the searchfar twin's predicate.
  const r = stepFarSearch(bot, p.cursor, p.kind === 'bring'
    ? { gate: (q) => bringMod.descentGated(bot.entity && bot.entity.position, q) }
    : undefined)
  if (!r.done) return
  ctx.pendingSearch = null
  if (r.result === 'unknown') {
    bot.chat(`unknown block: ${p.name}`)
    return
  }
  const edge = (r && typeof r.edge === 'number') ? r.edge : loadedSearchRadius(bot)
  if (p.kind === 'bring') {
    const bp0 = bot.entity && bot.entity.position
    if (bp0) {
      // Shells done (atl.15): the verdict weighs live exposed (a) against
      // memory (b) and the dig (c) — the stashed 48 hit when creation saw
      // buried ore, else the far hit itself. Contested asks the model once
      // (the tick awaits this); the cache rides onto the new order. The
      // cursor ran in exposed mode (atl.19), so (c) rides r.buried (the
      // second pass over the same hits).
      const stash = p.buried && p.buried.position ? p.buried : null
      const far = r.result && r.result.exposed !== false ? bringMod.liveExposed(bp0, r.result, bot) : null
      const farBuried = r.result && r.result.exposed === false ? r.result : (r.buried || null)
      // A gated stash falls back to the far shaft (chv): buriedCand returns
      // null past the gate, and the stash merely existing must not hide a
      // diggable far hit (the searchfar twin already falls back this way).
      const buried = (stash && bringMod.buriedCand(bp0, stash, bot)) || (farBuried ? bringMod.buriedCand(bp0, farBuried, bot) : null)
      let mem = null
      try { mem = bringMod.memoryExposed(bot, ctx, bp0, p.name, null) } catch (_) { mem = null }
      const exposed = bringMod.bestExposed(far, bringMod.memoryInBudget(mem, buried))
      if (!exposed && !buried) {
        // atl.8: open the order instead of refusing — the first tick walks
        // search legs (the far shells just came up empty, skip the re-scan).
        const ao = bringMod.canBringName(bot, p.name) ? null : bringMod.openAcquireOrder(bot, ctx, p) // h0lo.75
        if (!ao && !bringMod.canBringName(bot, p.name)) {
          bot.chat(`${p.name}: no source I know`)
          return
        }
        if (ao) bot.chat(ao.acqLine)
        homeMod.releaseMeet(bot, ctx)
        // A shaft the gate dropped (chv) rides along for the honest refusal:
        // the stashed 48 hit when creation saw buried ore, else the far hit,
        // else a gated deep hike (atl.22).
        const gated = stash || farBuried || r.gated
        ctx.bring = ao || {
          kind: 'block', name: p.name, want: p.want, by: p.by, phase: bringMod.openPhase(ctx),
          have: 0, announced: false, searchSkipFar: true,
          ...(p.self ? { self: true } : {}),
          deepVein: gated ? bringMod.deepVeinOf(bp0, gated) : undefined,
        }
        try {
          ctx.bring.farCache = { x: bp0.x, y: bp0.y, z: bp0.z, edge, hit: null, buriedHit: null }
        } catch (_) { /* cache best-effort */ }
        // The handover takes the body (jr2.2): a stale stay must not
        // survive, and a body asleep from the pending wait must wake.
        ctx.step = null
        ctx.stepStatus = null
        stepMod.nextStepGen(ctx)
        ctx.gohome = null
        ctx.stay = null
        ctx.shelter = null
        ctx.inShelter = false
        wakeBody(bot)
        ctx.paused = false
        return
      }
      // The ask suspends: re-arm the pending token across the await so a
      // mid-ask retire (stop/death/newer order) aborts the commit below.
      // Non-contested verdicts never suspend (no brain call to await).
      const d0 = bringMod.decideBringSource(exposed, buried)
      let c
      const cache = {}
      if (!d0.contested) {
        c = { action: d0.pick === 'buried' ? 'dig_buried' : 'walk_exposed' }
      } else {
        ctx.pendingSearch = p
        p.deciding = true
        try {
          c = await bringMod.chooseBringSource(ctx && ctx.brain, bringMod.sourceText(p, exposed, buried), exposed, buried, cache)
        } finally {
          p.deciding = false
        }
        if (!ctx || ctx.pendingSearch !== p) return // retired mid-ask: touch nothing
        ctx.pendingSearch = null
      }
      if (ticker && typeof ticker.clearStuck === 'function') ticker.clearStuck()
      // Bring owns the body now: end any night step at once (module scope has
      // no resetNightStep, so inline it). canDig is the body's (body.js):
      // clearing the walk above ends the borrow; the lease re-applies it.
      ctx.step = null
      ctx.stepStatus = null
      stepMod.nextStepGen(ctx)
      ctx.gohome = null
      ctx.stay = null
      ctx.shelter = null
      ctx.inShelter = false
      wakeBody(bot) // jr2.2: an order takes the body even at night
      const pick = c.action === 'dig_buried' ? 'buried' : 'exposed'
      const win = pick === 'buried' ? buried : exposed
      const rival = pick === 'buried' ? exposed : buried
      console.log(bringMod.verdictLine(p.name, exposed, buried, pick))
      // A refusal (tier/unbringable) leaves a surviving older order in
      // place: attach the verdict only to an order this commit created
      // (revmux 02 core-1), never graft it onto the old one.
      const prev = ctx.bring
      bot.chat(startBlockOrder(bot, ctx, p, bringMod.choiceRes(win, rival, bp0)))
      if (ctx.bring && ctx.bring !== prev) {
        ctx.bring.verdict = bringMod.verdictFacts(exposed, buried, pick)
        if (cache.sourceAsked) { ctx.bring.sourceAsked = true; ctx.bring.sourcePick = cache.sourcePick }
        try {
          ctx.bring.farCache = {
            x: bp0.x, y: bp0.y, z: bp0.z, edge, hit: far,
            buriedHit: farBuried ? bringMod.buriedCand(bp0, farBuried, bot) : null,
          }
        } catch (_) { /* cache best-effort */ }
      }
      return
    }
    if (!r.result) {
      // atl.8: open the order instead of refusing — the first tick walks
      // search legs (the far shells just came up empty, skip the re-scan).
      const ao = bringMod.canBringName(bot, p.name) ? null : bringMod.openAcquireOrder(bot, ctx, p) // h0lo.75
      if (!ao && !bringMod.canBringName(bot, p.name)) {
        bot.chat(`${p.name}: no source I know`)
        return
      }
      if (ao) bot.chat(ao.acqLine)
      homeMod.releaseMeet(bot, ctx)
      ctx.bring = ao || {
        kind: 'block', name: p.name, want: p.want, by: p.by, phase: bringMod.openPhase(ctx),
        have: 0, announced: false, searchSkipFar: true,
        ...(p.self ? { self: true } : {}),
      }
      // The handover takes the body (revmux 02-review): same inline reset as
      // the found branch — a stale stay must not survive, and a body asleep
      // from the pending wait must wake.
      ctx.step = null
      ctx.stepStatus = null
      stepMod.nextStepGen(ctx)
      ctx.gohome = null
      ctx.stay = null
      ctx.shelter = null
      ctx.inShelter = false
      wakeBody(bot)
      ctx.paused = false
      return
    }
    if (ticker && typeof ticker.clearStuck === 'function') ticker.clearStuck()
    // Bring owns the body now: end any night step at once (module scope has
    // no resetNightStep, so inline it). canDig is the body's (body.js):
    // clearing the walk above ends the borrow; the lease re-applies it.
    ctx.step = null
    ctx.stepStatus = null
    stepMod.nextStepGen(ctx)
    ctx.gohome = null
    ctx.stay = null
    ctx.shelter = null
    ctx.inShelter = false
    wakeBody(bot) // jr2.2: an order takes the body even at night
    bot.chat(startBlockOrder(bot, ctx, p, r.result))
    return
  }
  if (!r.result) {
    bot.chat(`no ${p.name} within ${edge} blocks (loaded area)`)
    return
  }
  answerFound(bot, ticker, p.by, p.refY, r.result)
}

// A pending far search belongs to the order or question that started it:
// any mode change or death retires it, so a late completion can never
// override stop, follow, work, or a newer order.
function clearPendingSearch(ctx) {
  if (ctx) ctx.pendingSearch = null
}

// Deterministic order (vf8e.17): `do <step> [count]` runs one whitelisted
// step through the SAME plan executive as an LLM plan (installPlan + tick),
// with no Messages call — the rig's path (no API key there) and the
// owner's deterministic path in prod. Accepts ORDER_STEPS and workSteps()
// (hand work steps and loaded skill steps: `do gather`, `do light`,
// `do gen_park 3`); anything else refuses with the whitelist line. Roster
// players only, never a peer bot line; swarm helpers never reach here (the
// stop/flat allowlist above). While following it answers the same path an
// LLM plan would (the executive owns work mode from here on).
function doPlan(bot, ticker, ctx, playerName, username, senderUuid, msg) {
  const m = /^do\s+([a-z0-9_]+)(?:\s+(\d+))?$/.exec(msg)
  if (!m) { bot.chat('try: do light'); return }
  const id = m[1]
  if (['need', 'acquire', 'abandon'].includes(id)) { bot.chat(`no step "${id}" — try: help`); return }
  // Prototype-safe (vf8e.17 verifier): a plain ORDER_STEPS[id] lookup hits
  // inherited members (`do constructor`), and `.args` of that throws
  // uncaught in the chat handler. Only own entries count.
  const order = llmOrders.orderStep(id)
  if (!order && !llmOrders.workSteps().includes(id)) {
    bot.chat(`no step "${id.slice(0, 20)}" — try: help`)
    return
  }
  // bring/find need an item the `do` grammar cannot carry — point at the
  // verb instead of feeding `bring me undefined` into the executive.
  if (order && order.args.includes('item')) {
    bot.chat(id === 'find' ? 'try: find me iron' : 'try: bring me coal')
    return
  }
  const step = { step: id }
  if (m[2] != null) {
    const max = (order && order.max) || 64
    const count = Math.floor(Number(m[2]))
    if (!(count >= 1 && count <= max)) { bot.chat('try: do light'); return }
    step.count = count
  }
  // A valid `do` clears a pending ask first (its late answer must not
  // clobber the install); installPlan then releases and replaces a running
  // plan itself — cancel() would drop the plan without releasing its
  // bring/lead/flat executor.
  ctx.llmAsk = null
  llmOrders.installPlan(bot, ctx, {
    text: msg, by: playerName, ticker,
    feed: (line) => handleChat(bot, ticker, username, line, senderUuid),
    explicit: true, // deterministic player order, like `plan <order>`
  }, [step])
}

// vf8e.6: the owner orders that end a running LLM plan.
// Fixed argless commands a one-edit typo maps to ('follwo me'), only when
// exactly one is that close; short words (stop, share) are never guessed.
const TYPO_COMMANDS = ['follow me', 'go work', 'come home', 'go home', 'go castle', 'build here', 'build castle', 'build farm', 'lead anyway']
function editDist1(a, b) {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 1) return 2
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return 1
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2) ? 1 : 2
  }
  const [l, sh] = a.length > b.length ? [a, b] : [b, a]
  return l.slice(i + 1) === sh.slice(i) ? 1 : 2
}
function fixTypo(msg) {
  if (msg.length < 6 || TYPO_COMMANDS.includes(msg) || OWNER_ORDER.test(msg)) return msg
  // Every word keeps its first letter ('no work' is not 'go work', 'build
  // there' is not 'build here'): typos land inside words, not on meaning.
  const heads = (t) => t.split(' ').map((w) => w[0]).join(' ')
  const hits = TYPO_COMMANDS.filter((c) => heads(c) === heads(msg) && editDist1(msg, c) === 1)
  if (hits.length !== 1) return msg
  console.log(`chat typo "${msg}" -> "${hits[0]}"`)
  return hits[0]
}
const OWNER_ORDER = /^(?:stop|follow me|go work|free|lead anyway|come home|go home|go castle|build here|build farm|build sheep farm at -?\d+ -?\d+ -?\d+|build castle(?: \d+)?|build lighthouse(?: \d+)?|castle(?: .*)?|lighthouse(?: (?:stop|go|forget|repair|tidy))?|find me(?: .*)?|demolish(?: .*)?|tidy(?: .*)?|patch(?: .*)?|flat(?: .*)?|make flat(?: .*)?|flatten(?: .*)?|deforest(?: \d+)?|reforest(?: \d+)?|share|bring me(?: .*)?|make(?: .*)?|craft(?: .*)?)$/
// vf8e.17: the `do <step> [count]` grammar. Only grammar-shaped lines take
// the deterministic verb (a valid one replaces the running plan through
// installPlan); anything else starting with `do ` (`do you have coal`)
// stays chatter and keeps the old path to the LLM planner. `do` is NOT in
// OWNER_ORDER on purpose: a typo (`do lgiht`) or a refusal must never
// cancel a running plan.
const DO_LINE = /^do\s+[a-z0-9_]+(?:\s+\d+)?$/

// idkcraft-rd6q: OWNER_USERNAME — when set, only that player's lines become
// orders; everyone else's lines stay chatter (silently ignored, never
// refused — strangers must not draw a chat line). Empty/unset = everyone,
// the behaviour before. Compared case-insensitively with the leading dot
// stripped, so Bedrock '.Name' and Java 'Name' read as the same person.
// Peer-bot/worker/swarm sieves above are unchanged; greetings (greet.js,
// arrival path) and read-only help/status stay open.
function ownerOnlyName() {
  const o = process.env.OWNER_USERNAME
  return o != null && String(o).trim() !== '' ? String(o).trim() : null
}
function ownerLineOk(playerName) {
  const o = ownerOnlyName()
  if (!o) return true
  const n = (s) => String(s || '').replace(/^\./, '').toLowerCase()
  return n(playerName) === n(o)
}

function stopBuilder(bot) {
  if (typeof bot.stopBuild !== 'function') return
  try { bot.stopBuild().catch(() => { /* builder's deadline still applies */ }) } catch (_) { /* best-effort stop */ }
}

function startFarm(bot, ticker, ctx, at, shared) {
  const current = ctx.farmBuild?.pasture ? ctx.farmBuild.previousFarm : ctx.farmBuild
  let reuse = shared && farm.same(current?.at, at)
  if (reuse && current.site) {
    // Migrate an existing owner plot before another listener surveys around it.
    reuse = farm.same(current.site, farm.plot(bot, at, current.site))
  }
  if (reuse) {
    ctx.farmBuild = current
    current.ordered = true
    current.fleetFarm = true
  } else {
    if (ctx.farmBuilderFlight && !ctx.farmBuilderFlight.stopping) {
      ctx.farmBuilderFlight.stopping = true
      stopBuilder(bot)
    }
    ctx.farmBuild = { ordered: true, at, ...(shared && { fleetFarm: true }) }
  }
  bot.chat(`building a farm here at ${at.x} ${at.y} ${at.z}`)
  ticker?.work('farm')
}

function handleChat(bot, ticker, username, message, senderUuid) {
  if (username === bot.username) return
  // Hybrid worker (idkcraft-jlda.2): its chat is Baritone/console noise,
  // never an order — out at once, before the resolve and the log line.
  if (worker.isWorker(username)) return
  // tpd1: swarm bots' chat (`flat 10/11…`, `flat done…`) is never an order
  // either — parsed, every progress line drew N-1 `try: flat 16` replies.
  // zchb: the one exception — a helper adopts the main bot's flat relay
  // (the square and level it resolved from the speaker at command time).
  if (worker.isSwarmBot(username)) {
    ticker?.demolitionRelay?.(username, message) // accept() admits only the job's leader
    const relay = ticker && ticker.swarmHelper && username === process.env.BOT_PEER_USERNAME && typeof ticker.setFlat === 'function'
      ? flatMod.parseRelay(message) : null
    if (relay) console.log(`flat relay from=${username} reply=${ticker.setFlat({ ...relay, explicit: true, relay: true })}`)
    return
  }
  const playerName = resolvePlayer(bot, username, senderUuid)
  // idkcraft-rd6q: the order gate — every order branch below (and llmAsk)
  // requires it; help/status/chatter do not.
  const ownerOk = ownerLineOk(playerName)
  let msg = message.toLowerCase().trim()
  // gs5s: any '<Name>: <command>' is addressed, including unknown names.
  // Drop other names before command handling or LLM orders; broadcasts stay unchanged.
  const addr = /^([\w.]{1,32}):\s*(.*)$/.exec(msg)
  if (addr) {
    if (addr[1] !== String(bot.username).toLowerCase()) return
    msg = addr[2]
  }
  msg = fixTypo(msg)
  // h0lo.67: the lighthouse is a castle project; its status/forget/stop words are the castle's.
  const lighthouseWord = /^lighthouse(?: (?:stop|go|forget|repair|tidy))?$/.test(msg)
  if (lighthouseWord) msg = 'castle' + msg.slice('lighthouse'.length)
  // Puppet sessions (idkcraft-jlw7): the only incoming-chat tag — session
  // review tells from=IdkTester apart from live players. No metric label.
  console.log(`chat from=${playerName} msg=${msg}`)
  // vewo.1: a swarm helper answers only `stop` and the flat family (the
  // main bot answers everything else); an allowlist, silent — N identical
  // refusal lines are the chatter. startWork/setFollow keep their own guards.
  if (ticker && ticker.swarmHelper && !/^(?:stop|(?:flat|make flat|flatten)(?: .*)?)$/.test(msg)) return
  // vf8e.6: LLM orders (BOT_LLM_ORDERS=1) — a roster player's line the FSM
  // cannot parse asks the model for a plan; the plan's own re-fed lines never
  // go back to it. Flag off: llmAsk is false and nothing below changes.
  const lctx = bot._tickerCtx
  // Peer bots (v1/v2 hear each other's lines) never spend a call.
  const peerBot = worker.botNames().includes(username)
  if (!addr && msg === 'build farm' && (peerBot || fleet.role(bot) === 'listener')) return
  if (!addr && /^build (?:castle|lighthouse)(?: \d+)?$/.test(msg) && (fleet.role(bot) === 'listener' || peerBot)) {
    console.log(`castle order cmd="${msg}" by=${playerName} ignored=${peerBot ? 'peer-bot' : 'fleet-listener'}`)
    return
  }
  const llmAsk = (fallback, text = msg, explicit = false, bringGoal = null, fallbackFn = null) => {
    if (!(ticker && lctx && !peerBot && ownerOk && llmOrders.enabled() && !llmOrders.feeding(lctx) && worker.players(bot)[playerName])) return false
    const fired = llmOrders.ask(bot, lctx, { text, by: playerName, ticker, fallback, fallbackFn, bringGoal, explicit, feed: (line) => handleChat(bot, ticker, username, line, senderUuid) })
    // qxql.9 owner ring: the order the model reads. OWNER_ORDER lines are
    // pushed by the cancel branch below, so only other fired asks push here
    // (explicit `plan <order>`, unknown-bring names and roster chatter).
    if (fired && !(text === msg && OWNER_ORDER.test(msg))) { try { pushOrderLog(lctx, text) } catch (_) { /* ring best-effort */ } }
    return !!fired
  }
  // A failed adoption must leave even an unrelated pending order untouched.
  if (/^castle ad[ao]pt(?: |$)/.test(msg)) {
    if (!ownerOk || peerBot || process.env.BOT_BODY !== 'baritone' || !lctx || !ticker?.setCastle) return
    const role = fleet.role(bot)
    if (!addr && role === 'listener') return
    const reply = adoptCastle(bot, ticker, lctx, playerName, msg, !addr && role === 'member')
    console.log(`castle order cmd="${msg}" by=${playerName} reply="${reply}"`)
    bot.chat(reply)
    return
  }
  // Any other owner order ends the plan (its next work step would undo a
  // come home / go castle / flat); status, help, brain and chatter do not.
  const repeatingShare = msg === 'share' && require('./behaviours/share-retreat').busy(lctx)
  if (!peerBot && ownerOk && !repeatingShare && !llmOrders.feeding(lctx) && OWNER_ORDER.test(msg)) {
    if (lctx?.pendingSearch?.kind === 'farm') clearPendingSearch(lctx)
    if (lctx?.castle && !/^castle(?: |$)/.test(msg)) castleMod.manualTidy(lctx.castle, false)
    require('./behaviours/food-recovery').invalidate(lctx)
    try { pushOrderLog(lctx, msg) } catch (_) { /* ring best-effort */ }
    llmOrders.cancel(lctx, msg.split(' ')[0])
    if (!/^deforest(?: |$)/.test(msg)) deforest.cancel(bot, lctx)
  }
  if (msg === 'follow me') {
    if (!ownerOk) return
    if (ticker) ticker.setFollow(playerName)
    const seenEntry = worker.players(bot)[playerName]
    const seen = seenEntry && seenEntry.entity
    if (seen) {
      bot.chat(`Following ${playerName}`)
    } else {
      // Honest: the server sends no coordinates for an out-of-range player
      // and the bot is not OP, so it cannot walk there — say where it is.
      const bp = bot.entity && bot.entity.position
      const at = bp ? `${Math.round(bp.x)} ${Math.round(bp.y)} ${Math.round(bp.z)}` : 'unknown'
      const sp = bot.spawnPoint
      const dist = bp && sp ? ` (~${Math.round(Math.hypot(bp.x - sp.x, bp.y - sp.y, bp.z - sp.z))} blocks from spawn)` : ''
      bot.chat(`I can't see you — I'm at ${at}${dist}; come closer or /tp ${bot.username} ${playerName}`)
    }
  } else if (msg === 'stop') {
    if (!ownerOk) return
    if (ticker) {
      if (!addr && lctx?.pendingSearch?.ticket) {
        try { fleet.cancelSearch(bot, lctx.pendingSearch.ticket) } catch (_) { /* local stop still wins */ }
      }
      ticker.setFollow('')
      ticker.stop()
    }
  } else if (msg === 'lead anyway') {
    if (!ownerOk) return
    const offer = deepOffers.get(playerName)
    deepOffers.delete(playerName)
    if (offer) {
      bot.chat(`leading you to ${offer.name}, ${offer.distance} blocks, follow me`)
      if (ticker && typeof ticker.setLead === 'function') ticker.setLead({ name: offer.name, pos: offer.pos, by: playerName, lastProgressAt: Date.now() })
    } else {
      bot.chat('no deep find on hold — ask me to find something first')
    }
  } else if (msg === 'go work' || msg === 'free') {
    if (!ownerOk) return
    // Owner resume (vmzq.3): an L2 task park clears on the explicit order
    // (internal work() entries — login adoption, resumeWork — keep it; a
    // restart re-arms an L3 latch as one 60-min retry, neuc.40). Owner
    // castle parks keep theirs.
    try {
      if (taskMod.clearTaskParks(bot && bot._tickerCtx) && ticker) ticker.saveMemory()
    } catch (_) { /* resume best-effort */ }
    if (ticker) ticker.work()
    bot.chat(`on my own; say 'follow me' to call me`)
  } else if (msg === 'come home' || msg === 'go home') {
    if (!ownerOk) return
    if (ticker && typeof ticker.setComehome === 'function') bot.chat(ticker.setComehome({ by: playerName }))
  } else if (msg === 'go castle') {
    if (!ownerOk) return
    if (ticker && typeof ticker.setGocastle === 'function') {
      const reply = ticker.setGocastle({ by: playerName })
      if (reply) bot.chat(reply)
    }
  } else if (msg === 'build here') {
    if (!ownerOk) return
    const speakerEntry = worker.players(bot)[playerName]
    const speaker = speakerEntry && speakerEntry.entity
    const pos = speaker && speaker.position
    // b2o: out of tracking range is an answer, not silence — the server
    // sends no coordinates and the bot cannot walk there.
    if (!pos || typeof pos.x !== 'number') {
      bot.chat("I can't see you, come closer")
      return
    }
    // vmzq.12: past tracking range the entity position is last-known, not
    // live — refuse it the same way instead of siting on stale coords.
    const bp = bot.entity && bot.entity.position
    if (bp && typeof bp.x === 'number' && typeof bp.y === 'number' && typeof pos.y === 'number') {
      if (Math.hypot(bp.x - pos.x, bp.y - pos.y, bp.z - pos.z) > BUILD_HERE_RANGE) {
        bot.chat("I can't see you, come closer")
        return
      }
    }
    // rpw: always a new site, even over a built home — the owner asked.
    // The new home becomes current (gohome/night go there); old walls stay
    // protected by build.js guardOwnWalls (block-type based, not site).
    // b2o: then the same transition as 'go work' — follow drops the body
    // and the goal loop starts building instead of trailing the owner.
    // xxmn: a fresh flat guarantees level ground at its anchor — search
    // there first so `flat` then `build here` just works even if the
    // speaker moved. siteFor still validates geometrically, so this can
    // only add a fit, never found a bad site; a miss falls back to the
    // speaker like before.
    const lctx = bot._tickerCtx
    const anchor = siteMod.flatAnchorEnd(lctx && lctx.flatEnd, !!(lctx && lctx.flat), pos, Date.now())
    const site = (anchor && goal.siteFor(bot, anchor)) || goal.siteFor(bot, pos)
    // vmzq.12: validated sites only — every footprint uneven, wet or
    // unloaded refuses honestly instead of founding blind. Unloaded heals
    // (chunks load, the owner re-orders); wet or uneven needs another spot.
    if (!site) {
      let groundLoaded = false
      try {
        groundLoaded = typeof bot.blockAt === 'function' &&
          bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z))) != null
      } catch (_) { groundLoaded = false }
      bot.chat(groundLoaded
        ? 'no flat dry ground near you — try another spot'
        : "I can't see the ground there yet — say build here again in a moment")
      return
    }
    if (ticker && typeof ticker.setHome === 'function') {
      if (process.env.BOT_BODY === 'baritone') {
        site.ownerRequestedBuild = true
        // Farm batches live on the farm's own builder state. A new house
        // still uses the work lease, so the bridge needs an explicit stop.
        if (lctx?.farmBuild?.state?.buildCellsInFlight || lctx?.castleBuildFlight) stopBuilder(bot)
      }
      ticker.setHome(site, { fresh: true })
    }
    if (ticker) ticker.work()
    const st = (site && site.site) || {}
    bot.chat(`building a home at ${st.x} ${st.y} ${st.z}`)
  } else if (msg.startsWith('build sheep farm')) {
    if (!ownerOk || peerBot || !lctx || process.env.BOT_BODY !== 'baritone' || (!addr && fleet.role(bot) === 'listener')) return
    const coords = /^build sheep farm at (-?\d+) (-?\d+) (-?\d+)$/.exec(msg)
    const [x, y, z] = coords ? coords.slice(1).map(Number) : []
    if (!coords || Math.max(Math.abs(x), Math.abs(z)) > 29999970 || y < -63 || y > 318) {
      return bot.chat('use build sheep farm at X Y Z (northwest corner, feet level)')
    }
    // Explicit coordinates are the shared plot, even for distant listeners.
    const current = lctx.farmBuild
    const at = { x, y, z }
    if (!current?.pasture || !farm.same(current.site, at)) {
      if (lctx.farmBuilderFlight && !lctx.farmBuilderFlight.stopping) {
        lctx.farmBuilderFlight.stopping = true
        stopBuilder(bot)
      }
      const previousFarm = current?.pasture ? current.previousFarm : current
      lctx.farmBuild = { pasture: true, ordered: true, site: { ...at }, at, previousFarm,
        fleetFarm: !addr && fleet.role(bot) === 'member' }
    } else {
      current.ordered = true
      current.visitAt = 0
      current.gapKeys = []
      if (current.state) current.state.buildSkip = []
    }
    bot.chat(`sheep pasture at ${x} ${y} ${z}, 9 by 9`)
    ticker?.work('farm')
  } else if (msg === 'build farm') {
    if (!ownerOk) return
    // qphv.1: the farm order — site chosen by the step (near the castle or house).
    const ctx = bot && bot._tickerCtx
    if (!ctx) return
    // Owner 2026-11-19: the farm goes where the speaker stands (like 'build here'), not
    // at the cheapest spot near the castle. Out of sight: the old castle-anchored order.
    const se = worker.players(bot)[playerName]
    const pos = se && se.entity && se.entity.position
    const bp = bot.entity && bot.entity.position
    const seen = pos && typeof pos.x === 'number' && (!bp || typeof bp.x !== 'number' || Math.hypot(bp.x - pos.x, bp.y - pos.y, bp.z - pos.z) <= BUILD_HERE_RANGE)
    const at = seen && { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
    if (!addr && fleet.role(bot) === 'member') {
      try {
        const shared = farm.order(bot, playerName, at)
        if (shared) startFarm(bot, ticker, ctx, shared, true)
        else ctx.pendingSearch = { kind: 'farm', by: playerName, until: Date.now() + 10000 }
      } catch (_) { bot.chat('farm: check shared storage and repeat build farm') }
      return
    }
    if (at) return startFarm(bot, ticker, ctx, at, false)
    if (ctx.farmBuild?.pasture) ctx.farmBuild = ctx.farmBuild.previousFarm
    const fb = ctx.farmBuild
    if (fb && fb.site) {
      const p = require('./behaviours/build').houseProgress(bot, { ...fb, kind: 'farm' })
      bot.chat(`farm at ${fb.site.x} ${fb.site.y} ${fb.site.z}: ${fb.built ? `built${require('./behaviours/farmbuild').upkeepStatus(bot, fb)}` : `${p.done}/${p.total}`}`)
      if (fb.built) return
    } else bot.chat('building a farm')
    ctx.farmBuild = { ...(fb || {}), ordered: true }
    if (ticker) ticker.work('farm')
  } else if (/^build (?:castle|lighthouse)(?: \d+)?$/.test(msg) || msg === 'castle' || msg.startsWith('castle ') || msg === 'repair') {
    if (!ownerOk) return
    // h0lo.74: a lighthouse word never reaches the (restored or only) castle.
    const lc = bot._tickerCtx
    let towerUp = lighthouseWord && lc && !blueprint.isLighthouse(lc.castle?.blueprintVersion)
    const ps = lc?.pendingSearch
    const searching = towerUp && blueprint.isLighthouse(ps?.version ?? ps?.cursor?.version)
    if (searching && /^castle (?:forget|stop)$/.test(msg)) {
      if (ps.ticket) try { fleet.cancelSearch(bot, ps.ticket) } catch (_) { /* local cancel still wins */ }
      clearPendingSearch(lc)
    }
    if (towerUp && msg === 'castle tidy' && !ps && resumeTower(bot, lc, ticker)) towerUp = false
    const towerOrder = /^build lighthouse/.test(msg) || (!towerUp && !/^build castle/.test(msg) && (lighthouseWord || (!lc?.castleShelf?.adopted && blueprint.isLighthouse(lc?.castle?.blueprintVersion))))
    const reply0 = towerUp ? (searching ? (lc.pendingSearch ? 'still looking for a lighthouse spot' : 'lighthouse search cancelled') : 'no lighthouse — say build lighthouse') : castleChat(bot, ticker, playerName, msg === 'repair' ? 'castle repair' : msg, !addr && !peerBot, lighthouseWord)
    // The forget reply already names both projects ('... back to my castle').
    const reply = towerOrder && reply0 && !/back to my castle|^I already have a castle/.test(reply0) ? blueprint.say(blueprint.lighthouseVersion(blueprint.LIGHTHOUSE_DEFAULT), reply0) : reply0
    console.log(`castle order cmd="${msg}" by=${playerName} reply="${reply || ''}"`)
    if (reply) bot.chat(reply)
  } else if (msg === 'status') {
    if (ticker && typeof ticker.status === 'function') ticker.status()
  } else if (msg === 'brain' || msg.startsWith('brain ')) {
    if (!ownerOk) return
    // Brain switch (d75): with a follow target only they may switch; with
    // nobody followed (work mode) any roster player may. Others get silence
    // and the engine never changes for them.
    const followed = ticker && typeof ticker.getFollowName === 'function' ? ticker.getFollowName() : null
    const allowed = ticker && playerName && (followed
      ? playerName === followed
      : !!worker.players(bot)[playerName])
    if (!allowed) return
    const arg = msg.slice(5).trim()
    if (!arg) {
      // Planner suffix only once the LLM planner is configured (vhlb.2):
      // without ANTHROPIC_API_KEY the reply stays 'brain: <engine>'.
      const pn = process.env.ANTHROPIC_API_KEY ? ` planner=${plannerName(bot._tickerCtx && bot._tickerCtx.brain)}` : ''
      bot.chat(`brain: ${ticker.getBrainEngine()}${pn}`)
      return
    }
    if (arg === 'off' || arg === 'laya' || arg === 'jev') {
      if (arg === 'jev' && !process.env.TYPESAFE_API_KEY) {
        bot.chat('jev: no api key')
        return
      }
      const from = ticker.getBrainEngine()
      const url = arg === 'laya' ? (layaUrl() || LAYA_URL_DEFAULT) : JEV_ENDPOINT
      // Manual off = FSM only, the LLM stall planner included (vhlb.2).
      const next = arg === 'off' ? { ...stubBrain, planner: 'none' } : hybridBrain(jevBrain(process.env.TYPESAFE_API_KEY, undefined, brainTimeoutMs(process.env), url))
      ticker.setBrain(next, arg)
      if (bot._tickerCtx) bot._tickerCtx.manualBrain = arg
      bot.chat(`brain: ${arg}`)
      console.log(`brain switch from=${from} to=${arg} by=${playerName}`)
    } else {
      bot.chat(`unknown brain: "${arg.slice(0, 30)}" — say help brain`)
    }
  } else if (msg === 'help' || msg.startsWith('help ')) {
    const topic = msg.slice(4).trim()
    if (!topic) {
      bot.chat(helpReply(1))
    } else if (/^\d+$/.test(topic)) {
      bot.chat(helpReply(Number(topic)) || `no help page ${topic.slice(0, 10)} — say help for the list`)
    } else {
      const cmd = lookupCommand(topic)
      if (cmd) bot.chat(detailLine(cmd))
      // Echo capped: the raw topic is unbounded player text, and an overlong
      // reply would be split past the 256-char chat cap.
      else bot.chat(`unknown command: "${topic.slice(0, 30)}" — say help for the list`)
    }
  } else {
    let m = msg.match(/^find me\s+(\S+)$/)
    if (!m) {
      const full = msg.match(/^find me\s+(.+)$/)
      if (full) {
        const candidate = full[1].trim()
        const trimCheck = bringMod.resolveItem(bot, candidate)
        if (trimCheck && trimCheck.isTrim) m = full
      }
    }
    if (m) {
      if (!ownerOk) return
      if (bot._tickerCtx) clearPendingSearch(bot._tickerCtx)
      const name = m[1].trim()
      const trimRes = bringMod.resolveItem(bot, name)
      if (trimRes && trimRes.isTrim) {
        const plan = bringMod.planItemGive(bot, trimRes, 1)
        if (plan && plan.have > 0) {
          bot.chat(`i have ${plan.items[0].name} in my pack, bringing it to you!`)
          if (ticker && typeof ticker.setBring === 'function') {
            ticker.setBring({ name, want: 1, by: playerName })
          }
          return
        }
      }
      const speakerEntry = worker.players(bot)[playerName]
      const speaker = speakerEntry && speakerEntry.entity
      const speakerY = speaker && typeof speaker.position?.y === 'number' ? speaker.position.y : null
      // No speaker entity (out of tracking range): judge depth from the
      // bot's own Y, the same fallback the ranking uses — never silently 0.
      const botY = bot.entity && typeof bot.entity.position?.y === 'number' ? bot.entity.position.y : null
      const refY = speakerY != null ? speakerY : botY
      const res = findNearest(bot, name, refY)
      if (res === 'unknown') {
        bot.chat(`unknown block: ${name}`)
      } else if (!res) {
        const search = startFarSearch(bot, name, refY)
        if (search === 'unknown') {
          bot.chat(`unknown block: ${name}`)
        } else if (!search) {
          bot.chat(`no ${name} within ${loadedSearchRadius(bot)} blocks (loaded area)`)
        } else {
          const t = ticker && bot._tickerCtx ? bot._tickerCtx : null
          if (t) t.pendingSearch = { cursor: search, kind: 'find', name, refY, by: playerName }
          bot.chat(`nothing within 48, widening the search for ${name}…`)
        }
      } else {
        answerFound(bot, ticker, playerName, refY, res)
      }
    } else if (msg === 'find me' || msg.startsWith('find me ')) {
      if (!ownerOk) return
      bot.chat('try: find me iron')
    } else if (msg === 'demolish' || msg.startsWith('demolish ')) {
      if (!ownerOk || peerBot) return
      const m = msg.match(/^demolish (\d+)$/)
      if (!m) bot.chat('try: demolish 8')
      else if (ticker?.setDemolish) {
        const reply = ticker.setDemolish({ radius: Number(m[1]), by: playerName, solo: !!addr })
        if (reply) bot.chat(reply) // gq49: a fleet strip helper answers nothing
      }
    } else if (msg === 'tidy' || msg.startsWith('tidy ')) {
      if (!ownerOk || peerBot) return
      const m = msg.match(/^tidy(?:\s+(\d+)(?:\s+at\s+(-?\d+)\s+(-?\d+))?)?$/)
      if (!m) bot.chat('try: tidy 8')
      else if (ticker?.setTidy) {
        const reply = ticker.setTidy({ radius: Number(m[1] ?? 8), by: playerName, solo: !!addr,
          ...(m[2] == null ? {} : { cx: Number(m[2]), cz: Number(m[3]) }) })
        if (reply) bot.chat(reply)
      }
    } else if (msg === 'patch' || msg.startsWith('patch ')) {
      if (!ownerOk || peerBot) return
      const m = msg.match(/^patch\s+(\d+)(?:\s+at\s+(-?\d+)\s+(-?\d+))?$/)
      if (!m) bot.chat('try: patch 8')
      else if (ticker?.setPatch) {
        const reply = ticker.setPatch({ radius: Number(m[1]), by: playerName, solo: !!addr,
          ...(m[2] == null ? {} : { cx: Number(m[2]), cz: Number(m[3]) }) })
        if (reply) bot.chat(reply)
      }
    } else if (msg === 'flat' || msg.startsWith('flat ') || msg === 'make flat' || msg.startsWith('make flat ') || msg === 'flatten' || msg.startsWith('flatten ')) {
      if (!ownerOk) return
      // tpd1: flat <r> [at] <x> <z> — an explicit anchor every swarm bot shares.
      const m = msg.match(/^(?:flat|make flat|flatten)(?:\s+(\S+)(?:\s+(?:at\s+)?(-?\d+)\s+(-?\d+))?)?$/)
      const r = m ? flatMod.parseRadius(m[1]) : null
      // zchb: a helper never resolves the owner's flat itself — it waits
      // for the main bot's relay so all strips share one square and level.
      if (ticker && ticker.swarmHelper) console.log('flat: helper waits for the main bot relay')
      else if (r == null) bot.chat('try: flat 16')
      else if (ticker && typeof ticker.setFlat === 'function') {
        const order = { radius: r, by: playerName, explicit: m[1] != null }
        if (m[2] != null) { order.cx = parseInt(m[2], 10); order.cz = parseInt(m[3], 10) }
        bot.chat(ticker.setFlat(order))
      }
    } else if (msg === 'share') {
      if (!ownerOk) return
      if (ticker && typeof ticker.setShare === 'function') {
        const r = ticker.setShare({ by: playerName })
        if (r) bot.chat(r)
      }
    } else if (msg === 'autonomous' || msg.startsWith('autonomous ')) {
      if (!ownerOk) return
      const m = msg.match(/^autonomous(?:\s+(on|off))?$/)
      if (!m) {
        bot.chat('try: autonomous on')
      } else if (ticker && typeof ticker.setAutonomous === 'function') {
        if (!m[1]) bot.chat(`autonomous is ${bot._tickerCtx && bot._tickerCtx.autonomous ? 'on' : 'off'}`)
        else bot.chat(ticker.setAutonomous(m[1] === 'on'))
      }
    } else if (msg === 'skills' || msg.startsWith('skills ')) {
      if (!ownerOk) return
      // vf8e.4: runtime kill switch for generated skills, until restart.
      const skills = require('./skills')
      const arg = msg.slice(6).trim()
      if (arg === 'off') {
        skills.disable()
        console.log(`skills off by=${playerName}`)
      }
      bot.chat(arg === '' || arg === 'off' ? `skills: ${skills.state()}` : 'try: skills off')
    } else if (msg === 'bring me' || msg.startsWith('bring me ')) {
      if (!ownerOk) return
      const m = msg.match(/^bring me\s+(.+?)(?:\s+(\d+))?$/)
      if (!m) {
        bot.chat('try: bring me coal')
      } else if (ticker && typeof ticker.setBring === 'function') {
        const name = bringMod.normalizeBringName(m[1])
        const food = bringMod.isFoodRequest(name)
        const sapling = bringMod.isSapling(name)
        const v2Bring = process.env.BOT_BODY === 'baritone' && /^[a-z0-9_]{1,40}$/.test(name) &&
          (food || !!bringMod.resolveItem(bot, name) || bringMod.canBringName(bot, name))
        const singular = v2Bring && /^(?:a|an)\s/.test(m[1])
        const defaultWant = food ? bringMod.WANT_FOOD : (sapling ? 1 : (/logs?$|_log$/.test(name) ? bringMod.WANT_LOGS : bringMod.WANT_ORE))
        const want = m[2]
          ? Math.min(bringMod.WANT_MAX, Math.max(1, parseInt(m[2], 10)))
          : (singular ? 1 : defaultWant)
        // On v2 the LLM can guide ordinary bring orders too. Its own
        // re-fed bring line bypasses this branch via feeding().
        if (v2Bring) {
          const fallback = () => { const reply = ticker.setBring({ name, want, by: playerName }); if (reply) bot.chat(reply) }
          if (llmAsk(null, msg, true, { item: name, remaining: want, history: [] }, fallback)) {
            if (typeof ticker.prepareBring === 'function') ticker.prepareBring()
            return
          }
        }
        const reply = ticker.setBring({ name, want, by: playerName })
        // vf8e.6: an unknown name ('bring me 8 torches') is the model's to
        // read; its empty answer chats this refusal after all.
        if (reply && !(/^unknown (?:item|block):/.test(String(reply)) && llmAsk(reply))) bot.chat(reply)
      }
    } else if (msg === 'make' || msg.startsWith('make ') || msg === 'craft' || msg.startsWith('craft ')) {
      // idkcraft-0jvh: explicit tool order ('make me a stone hoe', 'craft
      // iron axe'), english only, owner-only like the other order branches.
      // Anything the tool grammar rejects stays chatter for the model.
      if (!ownerOk) return
      const p = bringMod.parseToolRequest(msg)
      if (p && ticker && typeof ticker.setTool === 'function') {
        const r = ticker.setTool({ name: p.tool, by: playerName })
        if (r) bot.chat(r)
      } else llmAsk(null)
    } else if (msg.startsWith('plan ')) {
      // vf8e.6: force the planner on any line (A/B against the FSM parse).
      // (owner gate lives inside llmAsk.)
      llmAsk(null, msg.slice(5).trim(), true)
    } else if (msg === 'deforest' || msg.startsWith('deforest ')) {
      if (!ownerOk || peerBot) return
      const m = /^deforest(?:\s+(\d+))?$/.exec(msg)
      if (!m) bot.chat(deforest.RADIUS_USAGE)
      else if (ticker?.setDeforest) bot.chat(ticker.setDeforest({ radius: Number(m[1] ?? 8), by: playerName }))
    } else if (msg === 'reforest' || /^reforest \d+$/.test(msg)) {
      // idkcraft-rd6q: explicit reforest order — the setReforest handler
      // (orders.js), never the LLM plan path. Strict digits only: other
      // `reforest …` lines stay chatter for the owner model to read.
      if (!ownerOk) return
      if (ticker && typeof ticker.setReforest === 'function') {
        const n = msg === 'reforest' ? undefined : parseInt(msg.slice(9), 10)
        const r = ticker.setReforest({ count: n, by: playerName })
        if (r) bot.chat(r)
      }
    } else if (msg === 'go farm' || msg === 'farm' || /^farm \d+$/.test(msg)) {
      // idkcraft-1z1m: explicit farm order — the setFarm handler
      // (orders.js), never the LLM plan path. Strict digits only, like
      // reforest above.
      if (!ownerOk) return
      if (ticker && typeof ticker.setFarm === 'function') {
        const n = msg.startsWith('farm ') ? parseInt(msg.slice(5), 10) : undefined
        const r = ticker.setFarm({ count: n, by: playerName })
        if (r) bot.chat(r)
      }
    } else if (msg === 'do' || DO_LINE.test(msg)) {
      // vf8e.17: deterministic one-step plan, no model call. Only the
      // grammar lands here; other `do …` lines stay chatter below.
      if (ticker && lctx && !peerBot && ownerOk && !llmOrders.feeding(lctx) && worker.players(bot)[playerName]) {
        doPlan(bot, ticker, lctx, playerName, username, senderUuid, msg)
      } else llmAsk(null)
    } else {
      llmAsk(null)
    }
  }
}

// Castle order (idkcraft-g0z.3). The castle rises in front of the speaker
// (the way they look) with its gate facing back at them: the entrance apron
// lands two blocks ahead of their feet. Mineflayer yaw looks along
// (-sin, -cos); rot r = gate facing north/east/south/west.
function castleSite(pos, yaw, v = blueprint.BLUEPRINT_VERSION) {
  const y = typeof yaw === 'number' && Number.isFinite(yaw) ? yaw : 0
  const lx = -Math.sin(y)
  const lz = -Math.cos(y)
  const rot = castleMod.facing(lx, lz)
  const [dx, dz] = [[0, 1], [-1, 0], [0, -1], [1, 0]][rot] // the look axis (gate north: castle south)
  const bp = blueprint.blueprintOf(v) // new orders only
  const e = blueprint.rotatePlan([{ ...bp.ENTRANCE, kind: 'air' }], rot, bp.version)[0]
  const site = {
    x: Math.floor(pos.x) + 2 * dx - e.dx,
    y: Math.floor(pos.y),
    z: Math.floor(pos.z) + 2 * dz - e.dz,
  }
  return { site, rot }
}

// The house box plus a one-block yard (interior + walls + 1); a home
// without an interior reads as the v2 7x6 footprint.
function overlapsHome(home, site, rot, v = blueprint.BLUEPRINT_VERSION) {
  if (!home || !home.site) return false
  const lo = home.interior && home.interior.min ? { x: home.interior.min.x - 2, z: home.interior.min.z - 2 } : { x: home.site.x - 1, z: home.site.z - 1 }
  const hi = home.interior && home.interior.max ? { x: home.interior.max.x + 2, z: home.interior.max.z + 2 } : { x: home.site.x + 7, z: home.site.z + 6 }
  const { w, d } = blueprint.siteDimensions(rot, v)
  return site.x <= hi.x && site.x + w - 1 >= lo.x && site.z <= hi.z && site.z + d - 1 >= lo.z
}

const at = (p) => `${p.x} ${p.y} ${p.z}`

function startCastle(ticker, site, rot, announce, v = blueprint.BLUEPRINT_VERSION) {
  ticker.setCastle({ site, rot, blueprintVersion: v, phase: 'prep', blocked: {}, parked: false, announce })
  ticker.work('castle')
  const n = blueprint.blueprintOf(v).PLAN.filter((c) => blueprint.isPlaceTarget(c.kind)).length
  return `${blueprint.nounOf(v)} at ${at(site)}, ~${n} blocks, this will take many hours; I work while someone is online (or autonomous on)`
}

function fleetSiteGuard(ctx, saved, site, rot, version) {
  if ([ctx.home, ...saved.homes].some(h => overlapsHome(h, site, rot, version))) return true
  const { w, d } = blueprint.siteDimensions(rot, version)
  return [...saved.castles, ...(ctx.knownCastles || []), ...(ctx.castle?.site ? [ctx.castle] : [])].some(c => {
    const size = blueprint.siteDimensions(c.rot, c.blueprintVersion)
    const r = blueprint.apronR(c.blueprintVersion)
    return site.x < c.site.x + size.w + r && site.x + w > c.site.x - r &&
      site.z < c.site.z + size.d + r && site.z + d > c.site.z - r
  })
}

function adoptionGuidance(result) {
  const best = result.total && result.site
    ? ` Best match at ${at(result.site)}, growth ${result.pct}%, ${result.matched}/${result.total} structural blocks.` : ''
  const advice = {
    unloaded: 'Bring me closer so the whole castle loads, then retry.',
    mismatch: 'Check the walls and towers against the castle plan, then retry.',
  }
  return `castle check: ${result.reason}.${best} ${advice[result.reason] || 'Bring me near the castle door or storage chest and retry castle adopt.'}`
}

function adoptCastle(bot, ticker, ctx, playerName, cmd, shared) {
  const scale = /^castle ad[ao]pt(?: (\d+))?$/.exec(cmd)
  if (!scale || Number(scale[1]) > blueprint.MAX_SCALE_PCT) return `try castle adopt [0..${blueprint.MAX_SCALE_PCT}]`
  const hint = scale[1] === undefined ? undefined : Number(scale[1])
  const pos = worker.players(bot)[playerName]?.entity?.position
  if (![pos?.x, pos?.y, pos?.z].every(Number.isFinite)) return 'bring me within sight near the castle and retry castle adopt'
  const tower = ctx.castle?.phase === 'complete' && blueprint.isLighthouse(ctx.castle.blueprintVersion) &&
    (!ctx.castle.fleetProject || fleet.isCurrent(bot, ctx.castle)) ? ctx.castle : null
  if (tower && ctx.castleShelf?.adopted) return `already tracking castle at ${at(ctx.castleShelf.site)} while cleaning lighthouse`
  if (ctx.pendingSearch || ctx.fleetCastleAway || ctx.castleShelf) return 'another project is reserved — say castle to check its status before adopting'
  if (ctx.castle && !tower) {
    if (ctx.castle.adopted && ctx.castle.phase === 'complete' && (!ctx.castle.fleetProject || fleet.isCurrent(bot, ctx.castle))) return `already tracking castle at ${at(ctx.castle.site)}`
    return 'already tracking another project — check castle first'
  }
  const matcher = require('./castle-adopt')
  try {
    const ticket = shared && fleet.begin(bot)
    if (ticket && Date.now() - (fleet.lastSearch(bot, ticket) || 0) < FLEET_WAIT_MS) return 'fleet castle search in progress'
    let result = matcher.locateCastle(bot, pos, hint, shared ? null : ctx.peerCastle)
    if (!result.ok) return adoptionGuidance(result)
    const { site, rot, blueprintVersion } = result
    let anchor = { site, rot, blueprintVersion, adopted: true }
    if (ticket) {
      anchor = fleet.publish(bot, ticket, anchor)
      if (!anchor.adopted || anchor.rot !== rot || anchor.site.x !== site.x || anchor.site.y !== site.y || anchor.site.z !== site.z) return 'fleet project changed or conflicts — check castle first'
      // Neighboring percentages can round to the same structure. Every
      // member verifies the published version before accepting a tie.
      if (anchor.blueprintVersion !== blueprintVersion) {
        result = matcher.matchCastle(bot, anchor)
        if (!result.ok) return 'fleet castle differs from the nearby structure — check castle first'
      }
      if (!fleet.isCurrent(bot, anchor)) return 'fleet project changed — check castle first'
    }
    const adopted = { ...anchor, phase: 'complete', parked: true, blocked: {} }
    // Same arrangement as starting a lighthouse after adoption. Keep
    // the tower executor and its progress until the sweep hands back.
    const sweeping = tower?.fleetProject && tower.upkeepOwed !== false && !tower.parked
    const savedCastle = sweeping ? ticker.shelveCastle(adopted) : ticker.setCastle(adopted)
    ticker.selectResidence?.()
    if (savedCastle === false) return 'castle parked in memory only — check storage before restarting'
    const growth = Math.round((blueprint.scaleOf(anchor.blueprintVersion) - 1) * 100)
    if (sweeping) return `adopted castle at ${at(site)} as home. Finishing lighthouse cleanup first`
    return `adopted castle at ${at(site)}, growth ${growth}%, structural mismatches ${result.total - result.matched}. Parked — say castle repair or castle go`
  } catch (_) {
    return 'check the current world and castle storage, then retry castle adopt'
  }
}

// After handback the residence is active again. Only an explicit tidy can
// reopen maintenance, and only on a still-standing, current fleet tower.
function resumeTower(bot, ctx, ticker) {
  const home = ctx.castle
  if (!home?.adopted || !home.fleetProject || ctx.castleShelf || !blueprint.shelvable(home) ||
      !fleet.isCurrent(bot, home) || !(castleMod.tidyMs() > 0) || !ticker?.setCastle) return false
  let tower
  try {
    const ticket = fleet.begin(bot, blueprint.lighthouseVersion(blueprint.LIGHTHOUSE_DEFAULT))
    tower = fleet.read(bot, ticket)
    // Legacy towers shared the numbered castle sequence. Never reach past
    // an explicit retirement in the newer, independent tower sequence.
    if (!tower && ticket.generation === 1 && home.fleetProject > 1) {
      tower = fleet.read(bot, { ...fleet.ticketOf(home), generation: home.fleetProject - 1 })
    }
    if (!tower || tower.closed || !blueprint.isLighthouse(tower.blueprintVersion) ||
        !fleet.isCurrent(bot, tower) || !castleMod.siteLoaded(bot, tower)) return false
    const cells = blueprint.absPlan(tower.site, tower.rot, tower.blueprintVersion).cells.filter(c => blueprint.isPlaceTarget(c.kind))
    if (!cells.length || cells.filter(c => castleMod.done(bot, c)).length < cells.length * 0.99) return false
  } catch (_) { return false }
  ticker.setCastle({ ...tower, phase: 'complete', upkeepOwed: true, blocked: {}, parked: false })
  return true
}

function canJoinProject(ctx, version) {
  return !ctx.castle || (blueprint.isLighthouse(version) && blueprint.shelvable(ctx.castle) && !ctx.castleShelf)
}

function joinFleetCastle(bot, ctx, p, anchor) {
  clearPendingSearch(ctx)
  const current = ctx.castle
  const resume = anchor.resumePhase && !current?.fleetProject && current?.blueprintVersion === p.version &&
    current.rot === anchor.rot && ['x', 'y', 'z'].every(k => current.site[k] === anchor.site[k])
  if (anchor.closed || (!resume && !canJoinProject(ctx, p.version))) return 'fleet castle order ended'
  if (anchor.adopted) return 'fleet castle already adopted — say castle adopt nearby'
  if (anchor.blueprintVersion !== p.version) return 'a fleet castle at another scale is active; say castle forget first'
  if (overlapsHome(ctx.home, anchor.site, anchor.rot, anchor.blueprintVersion) && ctx.home?.kind !== 'castle') return 'the fleet castle overlaps my house'
  if (!fleet.isCurrent(bot, anchor)) return 'fleet castle order ended'
  p.ticker.setCastle({ ...(resume && current), ...anchor, phase: anchor.resumePhase || 'prep', blocked: {}, parked: false })
  p.ticker.work('castle')
  return `joining fleet castle at ${at(anchor.site)}`
}

const FLEET_WAIT_MS = 60000

function searchFromSpeaker(bot, ctx, p, speaker) {
  const pos = speaker.position
  p.origin = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
  console.log(`fleet castle search origin=${p.origin.x},${p.origin.y},${p.origin.z} version=${p.version}`)
  const saved = memory.personalSites(bot)
  const reject = (s, q) => fleetSiteGuard(ctx, saved, s, q, p.version)
  const { site, rot } = castleSite(pos, speaker.yaw, p.version)
  // Near-level only (h0lo.16); a steeper spot in front is left to the search's second pass.
  const r = !reject(site, rot) && castleMod.siteEval(bot, site, rot, p.version, { strict: true, share: castleMod.LEVEL_FIRST })
  if (r && !r.bad) return fleet.publish(bot, p.ticket, { site: { ...site, y: r.y }, rot, blueprintVersion: p.version })
  // Off the search grid: kept as the last resort when the whole search finds nothing.
  p.front = r && r.why === 'uneven' ? { site, rot } : null
  p.cursor = castleMod.startSiteSearch(p.origin, p.version, reject)
  p.cursor.missingChunks = new Map()
  return null
}

function advanceFleetCastle(bot, ctx, p) {
  if (!canJoinProject(ctx, p.version)) { clearPendingSearch(ctx); return }
  let anchor = fleet.read(bot, p.ticket)
  if (anchor?.closed) { clearPendingSearch(ctx); return }
  // The scan only reads terrain. Combat still owns movement via the normal
  // arbiter, and a parked bot may have a stale hostile snapshot indefinitely.
  const now = Date.now()
  if (!anchor && !p.origin) {
    const speaker = worker.players(bot)[p.playerName]?.entity
    if (speaker?.position) anchor = searchFromSpeaker(bot, ctx, p, speaker)
  }
  // The bridge fills announced chunks in the background. Revisit actual cache
  // misses once their columns are readable, even after the speaker has left.
  if (!anchor && !p.cursor && p.missingChunks && now < p.waitUntil &&
      [...p.missingChunks.values()].some(pos => bot.blockAt(pos))) {
    p.cursor = castleMod.startSiteSearch(p.origin, p.version, p.reject)
    p.cursor.missingChunks = new Map()
    p.missingChunks = null
  }
  if (!anchor && p.cursor) {
    if (!p.lastPulse || now - p.lastPulse >= FLEET_WAIT_MS / 3) {
      fleet.noteSearch(bot, p.ticket)
      if (p.lastPulse) {
        const cur = p.cursor
        const top = Object.entries(cur.why).sort((a, b) => b[1] - a[1])[0]
        const reason = top ? `, ${top[1]} blocked by ${SEARCH_WHY[top[0]] || top[0]}` : ''
        const progress = `fleet castle search: checked ${cur.i}/${cur.cands.length} spots (${cur.gradeShare ? 'extra leveling' : cur.loose ? 'slopes' : 'level ground'}), ${cur.cache.size} columns scanned${reason}`
        console.log(progress)
        bot.chat(blueprint.say(p.version, progress))
      }
      p.lastPulse = now
    }
    // Once the fallback shortlist is full, recheck it now instead of
    // probing hundreds more sites at one per tick. Resume if all went stale.
    const scans = typeof bot.blockDefinitionAt === 'function' ? 1200 : castleMod.SEARCH_SCANS
    const result = p.dry?.length >= 3 ? null : castleMod.stepSiteSearch(bot, p.cursor, scans)
    const strict = { strict: true, share: p.cursor.gradeShare }
    if (result && !result.done) return
    if (result?.site) {
      // Slices may span a player edit, a chunk unload or a new personal save.
      const guarded = fleetSiteGuard(ctx, memory.personalSites(bot), result.site, result.rot, p.version)
      const live = guarded ? { why: 'house' } : castleMod.siteEval(bot, { ...result.site, y: p.origin.y }, result.rot, p.version, strict)
      if (live.why) {
        p.cursor.why[live.why] = (p.cursor.why[live.why] || 0) + 1
        p.cursor.cache.clear()
        return
      }
      // qxql.120: prefer a site with reachable first work; a measured no-work site is kept as a fallback.
      const site = { ...result.site, y: live.y }
      const probe = fleetStarter.starterProbe(bot, site, result.rot, p.version)
      console.log(`fleet starter ${probe.kind} at=${site.x},${site.y},${site.z} face=${probe.face || '-'} reads=${probe.reads}`)
      if (probe.kind !== 'ready') {
        const why = probe.kind === 'none' ? 'nostarter' : 'unloaded'
        p.cursor.why[why] = (p.cursor.why[why] || 0) + 1
        for (const m of probe.missing) p.cursor.missingChunks.set(`${m.x >> 4},${m.z >> 4}`, new Vec3(m.x, m.y, m.z))
        // Unknown sites fall back too: today's search would publish them (edge of the loaded area).
        p.dry ||= []
        if (p.dry.length < 3 && !p.dry.some(c => c.site.x === site.x && c.site.z === site.z && c.rot === result.rot)) p.dry.push({ site, rot: result.rot })
        return
      }
      anchor = fleet.publish(bot, p.ticket, { site, rot: result.rot, blueprintVersion: p.version })
    } else if (p.dry && (p.dry = p.dry.filter(c => !fleetSiteGuard(ctx, memory.personalSites(bot), c.site, c.rot, p.version) &&
        !(c.r = castleMod.siteEval(bot, c.site, c.rot, p.version, strict)).why)).length) {
      const { site, rot, r } = p.dry.shift()
      anchor = fleet.publish(bot, p.ticket, { site: { ...site, y: r.y }, rot, blueprintVersion: p.version })
    } else if (!result) {
      return
    } else if (p.front && !fleetSiteGuard(ctx, memory.personalSites(bot), p.front.site, p.front.rot, p.version) &&
        !(p.front.r = castleMod.siteEval(bot, p.front.site, p.front.rot, p.version, strict)).why) {
      const { site, rot, r } = p.front
      p.front = null
      anchor = fleet.publish(bot, p.ticket, { site: { ...site, y: r.y }, rot, blueprintVersion: p.version })
    } else {
      // Keep the requested footprint. Reuse measured columns and check
      // between the original grid points before giving up on uneven ground.
      const cur = p.cursor
      console.log(`fleet castle search exhausted spots=${cur.cands.length} reasons=${JSON.stringify(cur.why)}`)
      if (!cur.gradeShare && (cur.why.uneven || (castleMod.largeCastle(p.version) && (cur.why.built || cur.why.water)))) {
        const finer = castleMod.startSiteSearch(p.origin, p.version, cur.reject, 2)
        finer.loose = true
        finer.gradeShare = 2
        finer.cache = cur.cache
        finer.missingChunks = cur.missingChunks
        p.cursor = finer
        bot.chat('Still looking for a castle site at the requested size. Checking every 2 blocks and allowing more leveling.')
        return
      }
      if (!p.refusal) p.waitUntil = now + FLEET_WAIT_MS
      p.refusal = `no fleet castle spot within ${p.cursor.radius} blocks — mostly ${SEARCH_WHY[result.why] || 'unsuitable ground'} (${result.n} of ${result.of} spots)`
      p.reject = p.cursor.reject
      p.missingChunks = p.cursor.missingChunks
      p.cursor = null
    }
  }
  if (anchor) return bot.chat(blueprint.say(p.version, joinFleetCastle(bot, ctx, p, anchor)))
  if (now >= p.waitUntil) {
    // A peer still scanning gets to finish. Its last pulse ages out on exit.
    if (now - (fleet.lastSearch(bot, p.ticket) || 0) < FLEET_WAIT_MS) return
    clearPendingSearch(ctx)
    bot.chat(blueprint.say(p.version, p.refusal ? `${p.refusal}; try another area and repeat the order`
      : "I couldn't see you for the fleet castle; come closer and repeat the order"))
  }
}

function orderFleetCastle(bot, ctx, ticker, playerName, version) {
  try {
    let ticket = fleet.begin(bot, version)
    let a = fleet.read(bot, ticket)
    // h0lo.65: an order after a broadcast forget wins over a project published
    // before it (the forget missed it: this bot had no linked castle).
    // shortcut: wall-clock, a forget received late can retire a newer project; bind to a generation if seen.
    const forgetAt = ticket.tower ? ctx.towerForgetAt : ctx.castleForgetAt
    if (a && (a.publishedAt || 0) <= (forgetAt || 0)) {
      console.log(`castle order retires stale fleet castle gen=${ticket.generation} v=${a.blueprintVersion} for v=${version}`)
      fleet.retire(bot, ticket)
      ticket = fleet.begin(bot, version)
      a = fleet.read(bot, ticket)
    }
    const p = { kind: 'castle', ticker, ticket, version, playerName, waitUntil: Date.now() + FLEET_WAIT_MS }
    if (!a && ticket.tower) {
      const existing = memory.soloLighthouse(bot, version)
      if (existing) a = fleet.publish(bot, ticket, existing)
    }
    if (a) return joinFleetCastle(bot, ctx, p, a)
    const speaker = worker.players(bot)[playerName]?.entity
    const previous = ctx.pendingSearch
    const sameTicket = previous?.ticket && previous.ticket.generation === ticket.generation &&
      previous.ticket.world === ticket.world && previous.ticket.dimension === ticket.dimension
    const pos = speaker?.position
    if (sameTicket && previous.playerName === playerName && previous.version === version &&
        ((!pos && !previous.origin) || (pos && previous.origin && ['x', 'y', 'z'].every(k => Math.floor(pos[k]) === previous.origin[k])))) {
      return previous.cursor ? 'still looking for a fleet castle site' : 'still waiting for the fleet castle site'
    }
    ctx.pendingSearch = p
    if (speaker?.position) {
      const anchor = searchFromSpeaker(bot, ctx, p, speaker)
      if (anchor) return joinFleetCastle(bot, ctx, p, anchor)
    }
    return p.cursor ? 'looking for a fleet castle site' : 'waiting for the fleet castle site'
  } catch (_) {
    clearPendingSearch(ctx)
    return 'fleet castle storage or world unavailable; repeat build castle to retry'
  }
}

function startStandaloneCastleSearch(bot, ctx, now) {
  if (!ctx.home?.built || ctx.castle || ctx.pendingSearch || now < (ctx.nextCastleSearchAt || 0)) return
  const pos = bot.entity?.position
  if (!pos) return
  ctx.nextCastleSearchAt = now + 60000
  ctx.pendingSearch = {
    kind: 'castle', ticker: ctx.ordersTicker,
    cursor: castleMod.startSiteSearch(pos, blueprint.BLUEPRINT_VERSION,
      (site, rot) => overlapsHome(ctx.home, site, rot)),
  }
}

const SEARCH_WHY = {
  water: 'water', uneven: 'ground too uneven', built: "somebody's buildings",
  house: 'house or castle overlap', unloaded: "ground I can't see (not loaded)",
  nostarter: 'no dry way in to start work',
}

// One tick of a castle site search (g0z.19): the found site becomes the
// order (the castle executor walks there), else an honest refusal naming
// the most common reason. A newer order, stop, follow or castle forget
// clears ctx.pendingSearch, so a late result never lands.
function advanceCastleSearch(bot, ctx, p) {
  const r = castleMod.stepSiteSearch(bot, p.cursor)
  if (!r.done) return
  ctx.pendingSearch = null
  if (!r.site) {
    const why = SEARCH_WHY[r.why] || 'nothing fits'
    bot.chat(blueprint.say(p.cursor.version, `I found no castle spot within ${p.cursor.radius} blocks — mostly ${why} (${r.n} of ${r.of} spots); try another area`))
    return
  }
  if (ctx.castle && !(blueprint.isLighthouse(p.cursor.version) && blueprint.shelvable(ctx.castle) && !ctx.castleShelf)) return // ordered meanwhile (another speaker)
  const { w, d } = blueprint.siteDimensions(r.rot, p.cursor.version)
  const f = p.cursor.from
  const dist = Math.round(Math.hypot(r.site.x + w / 2 - f.x, r.site.z + d / 2 - f.z))
  bot.chat(blueprint.say(p.cursor.version, `found a castle spot ${dist} blocks away, going there; ${startCastle(p.ticker, r.site, r.rot, true, p.cursor.version)}`))
}

// Stairs steps of the castle's plan (g0z.48): the upgrade converts exactly
// these — a laid v2 castle has 60 undone v3 cells, all stairs.
function stairsTotal(st) {
  try {
    return blueprint.absPlan(st.site, st.rot | 0, st.blueprintVersion).cells.filter((c) => c.kind === 'stairs').length
  } catch (_) { return 0 }
}

// The upgrade status line, or null when no upgrade is running: live
// remaining steps when the site is loaded, the plan total from afar.
function upgradeLine(bot, st, loaded) {
  if (!st.upgrade || st.phase === 'complete') return null
  let left = stairsTotal(st)
  if (loaded) {
    try {
      const e = castleMod.progressByKind(bot, st).stairs
      if (e) left = e.total - e.done
    } catch (_) { /* the total stands */ }
  }
  return `castle upgrading v${st.upgrade.from} -> v${blueprint.blueprintOf(st.blueprintVersion).version}, ${left} steps`
}

// Missing place cells of a castle by kind (g0z.56), most first; the moat
// is left out (a complete castle never re-digs it). Null when intact.
const WOOD_KINDS = new Set(['planks', 'frame', 'fence', 'door', 'chest'])
function damageOf(by) {
  const miss = Object.entries(by).filter(([k, e]) => k !== 'moat' && e.done < e.total)
    .map(([k, e]) => [k, e.total - e.done]).sort((a, b) => b[1] - a[1])
  const n = miss.reduce((s, [, m]) => s + m, 0)
  if (!n) return null
  return { n, kinds: miss.map(([k]) => k), line: `${n} cells missing (${miss.map(([k, m]) => `${k} ${m}`).join(', ')})` }
}

// One castle per bot: 'build castle' starts it, 'castle' reports, 'castle
// stop' / 'castle go' park and resume, 'castle repair' reports the damage
// and resumes the relay, 'castle forget' drops the project
// (the laid blocks stay), 'castle upgrade' relays a complete older castle
// to the current blueprint. Returns the reply line, or null for silence.
function castleChat(bot, ticker, playerName, cmd, broadcast, lighthouseWord = false) {
  const ctx = bot && bot._tickerCtx
  if (!ticker || !ctx || typeof ticker.setCastle !== 'function') return null
  const member = ctx.castle?.fleetProject ? ctx.castle : ctx.fleetCastleAway
  if (!lighthouseWord && ctx.castleShelf?.pendingMaintenance && blueprint.isLighthouse(ctx.castle?.blueprintVersion) &&
      cmd === 'castle stop') {
    const shelf = { ...ctx.castleShelf }
    delete shelf.pendingMaintenance
    ticker.shelveCastle(shelf)
    return 'cancelled queued castle maintenance'
  }
  if (!lighthouseWord && ctx.castleShelf?.adopted && blueprint.isLighthouse(ctx.castle?.blueprintVersion) &&
      (cmd === 'castle stop' || cmd === 'castle forget')) return 'castle is parked during lighthouse cleanup. Use lighthouse stop to pause the crew'
  const previousTicket = member ? fleet.ticketOf(member) : ctx.pendingSearch?.ticket
  const leavingAway = cmd === 'castle forget' && !!ctx.fleetCastleAway
  if (broadcast && cmd === 'castle forget') {
    if (previousTicket?.tower || blueprint.isLighthouse(ctx.castle?.blueprintVersion)) ctx.towerForgetAt = Date.now()
    else ctx.castleForgetAt = Date.now()
  }
  memory.syncFleetCastle(bot, ctx, leavingAway)
  if (lighthouseWord && cmd === 'castle tidy' && !blueprint.isLighthouse(ctx.castle?.blueprintVersion)) return 'lighthouse order ended'
  // The first recipient may already have retired the tower. Sync then
  // restored this member's castle, which the same forget must not erase.
  if (cmd === 'castle forget' && blueprint.isLighthouse(member?.blueprintVersion) && ctx.castle !== member) return 'lighthouse order ended'
  const st = ctx.castle
  if ((cmd === 'castle remodel' || cmd === 'castle gothic') && !lighthouseWord) {
    if (!broadcast) return `use ${cmd} for the whole crew`
    try {
      if (cmd === 'castle gothic' && !st?.remodelFrom && st?.blueprintVersion !== 200003) return 'need a legacy 200% fleet castle in prep'
      fleet.remodel(bot, st, cmd === 'castle gothic' ? 'gothic' : '')
      memory.syncFleetCastle(bot, ctx)
      if (ctx.castle?.blueprintVersion === require('./castle-gothic').VERSION) return 'remodeling this castle with a cathedral hall, rose window and spire'
      return ctx.castle?.remodelFrom ? 'remodeling this castle with taller rooms and a closer fence' : 'need a legacy large fleet castle in prep'
    } catch (err) {
      console.log('castle remodel failed:', err.message)
      return 'could not confirm castle remodel'
    }
  }
  const scale = /^build (castle|lighthouse)(?: (\d+))?$/.exec(cmd)
  if (scale) {
    const tower = scale[1] === 'lighthouse'
    const n = Number(scale[2] || (tower ? blueprint.LIGHTHOUSE_DEFAULT : 0)) // castle: percent growth; lighthouse: height
    if (tower && (n < blueprint.LIGHTHOUSE_MIN || n > blueprint.LIGHTHOUSE_MAX)) return `lighthouse height is ${blueprint.LIGHTHOUSE_MIN}..${blueprint.LIGHTHOUSE_MAX}`
    if (!tower && n > blueprint.MAX_SCALE_PCT) return `castle scale is 0..${blueprint.MAX_SCALE_PCT} percent`
    const v = tower ? blueprint.lighthouseVersion(n) : blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, n)
    if (ctx.fleetCastleAway) return 'my fleet castle is unavailable here; say castle forget to leave it'
    if (tower && broadcast && fleet.role(bot) === 'member' && st?.blueprintVersion === v &&
        !st.fleetProject && !st.parked && st.phase !== 'complete') return orderFleetCastle(bot, ctx, ticker, playerName, v)
    if (st && blueprint.isLighthouse(st.blueprintVersion)) return `I already have a lighthouse at ${at(st.site)} — say lighthouse forget first`
    if (st && !(tower && blueprint.shelvable(st) && !ctx.castleShelf)) return `I already have a castle at ${at(st.site)} — say castle forget first`
    if (broadcast && fleet.role(bot) === 'member') return orderFleetCastle(bot, ctx, ticker, playerName, v)
    clearPendingSearch(ctx)
    const speakerEntry = worker.players(bot)[playerName]
    const speaker = speakerEntry && speakerEntry.entity
    const pos = speaker && speaker.position
    if (!pos || typeof pos.x !== 'number') return "I can't see you, come closer"
    // The spot in front of the speaker first; else the bot searches the
    // nearest one itself (g0z.19), sliced over ticks by advancePendingSearch.
    const { site, rot } = castleSite(pos, speaker.yaw, v)
    const home = overlapsHome(ctx.home, site, rot, v)
    const r = home ? null : castleMod.siteEval(bot, site, rot, v)
    if (r && !r.bad) return startCastle(ticker, { ...site, y: r.y }, rot, false, v)
    const why = home ? `it would sit on my house at ${at(ctx.home.site)}` : r.bad
    ctx.pendingSearch = {
      kind: 'castle', by: playerName, ticker,
      cursor: castleMod.startSiteSearch(pos, v, (s, q) => overlapsHome(ctx.home, s, q, v)),
    }
    return `not right here (${why}) — looking for a castle spot within ${ctx.pendingSearch.cursor.radius} blocks…`
  }
  if (broadcast && cmd === 'castle forget' && previousTicket) {
    try { fleet.retire(bot, previousTicket) } catch (_) { return 'could not forget the fleet castle; try again' }
  }
  if (leavingAway && !st) return 'left the fleet castle'
  if (broadcast && cmd === 'castle stop' && ctx.pendingSearch?.ticket) {
    try { fleet.cancelSearch(bot, ctx.pendingSearch.ticket) } catch (_) { /* local stop still wins */ }
  }
  if (!st) {
    if (ctx.pendingSearch && ctx.pendingSearch.kind === 'castle' && (cmd === 'castle forget' || cmd === 'castle stop')) {
      clearPendingSearch(ctx)
      return 'castle search cancelled'
    }
    return 'no castle yet — say build castle'
  }
  if (!lighthouseWord && ctx.castleShelf?.adopted && blueprint.isLighthouse(st.blueprintVersion) &&
      ['castle', 'castle go', 'castle repair', 'castle tidy'].includes(cmd)) {
    const shelf = ctx.castleShelf
    if (cmd === 'castle repair' || cmd === 'castle tidy') {
      // Queue on the saved residence. Check membership only when we can start it.
      const pendingMaintenance = cmd.slice(7)
      const saved = ticker.shelveCastle({ ...shelf, pendingMaintenance })
      return `castle at ${at(shelf.site)}: ${pendingMaintenance} queued after lighthouse cleanup${saved ? '' : ' (not saved)'}`
    }
    return `castle at ${at(shelf.site)} parked while cleaning lighthouse at ${at(st.site)}${shelf.pendingMaintenance ? '; queued ' + shelf.pendingMaintenance : ''}`
  }
  if (cmd === 'castle') {
    const now = Date.now()
    let loaded = false
    // All four footprint corners (the v2 site spans up to 3x3 chunks).
    try {
      const { w, d } = blueprint.siteDimensions(st.rot | 0, st.blueprintVersion)
      loaded = [[0, 0], [w - 1, 0], [0, d - 1], [w - 1, d - 1]].every(([dx, dz]) => !!bot.blockAt(new Vec3(st.site.x + dx, st.site.y, st.site.z + dz)))
    } catch (_) { loaded = false }
    const blocked = Object.values(st.blocked || {}).filter((e) => e && e.until > now).length
    // Yard litter (g0z.44): own blocks left in the fence band of a complete
    // castle — reported, not chased when out of reach.
    let yard = ''
    if (loaded && st.phase === 'complete') {
      try {
        yard = `; yard litter ${castleMod.litterTargets(bot, ctx, st, now).length}${ctx.castleLitter?.partial ? ' (partial)' : ''}`
      } catch (_) { /* count best-effort */ }
    }
    const upgrading = upgradeLine(bot, st, loaded)
    // Tidy cadence (g0z.62): when the complete castle was last seen on site.
    let visit = ''
    if (st.phase === 'complete') {
      const ms = castleMod.tidyMs()
      const ago = typeof st.visitedAt === 'number' && st.visitedAt > 0 ? Math.floor((now - st.visitedAt) / 60000) : null
      const next = ms > 0 ? (ago === null ? 'now' : `in ${Math.max(0, Math.ceil((st.visitedAt + ms - now) / 60000))} min`) : 'off'
      visit = `; last visit ${ago === null ? 'never' : `${ago} min ago`}; next tidy ${next}`
    }
    const tail = `now: ${st.parked ? 'parked — say castle go' : (upgrading || st.status || 'waiting for its turn')}; blocked ${blocked}${yard}${visit}`
    if (!loaded) return `castle at ${at(st.site)}: too far to count; ${tail}`
    const by = castleMod.progressByKind(bot, st)
    let done = 0
    let total = 0
    for (const e of Object.values(by)) { done += e.done; total += e.total }
    const pct = total ? Math.floor((100 * done) / total) : 100
    // g0z.56: a complete castle reports its damage by kind, not the
    // per-kind laid counts (the relay re-lays exactly these cells).
    const dmg = st.phase === 'complete' ? damageOf(by) : null
    const ring = st.phase === 'complete' && castleMod.fenceStatus(bot, st, by).line
    if (dmg) return `${blueprint.nounOf(st.blueprintVersion)} at ${at(st.site)}: ${pct}%, ${dmg.line}${ring ? '; ' + ring : ''}; ${tail}`
    if (ring) return `castle at ${at(st.site)}: ${pct}% (${ring}); ${tail}`
    const parts = Object.entries(by).map(([k, e]) => `${k} ${e.done}/${e.total}`).join(', ')
    return `${blueprint.nounOf(st.blueprintVersion)} at ${at(st.site)}: ${pct}% (${parts}); ${tail}`
  }
  // A broadcast gets one progress feed. Addressed orders report directly.
  const report = !broadcast || !st.fleetProject || fleet.memberIndex(bot) === 0
  if (cmd === 'castle repair') {
    // g0z.56: owner-facing repair verb. The relay itself already runs on
    // every complete castle (castle.js pick: place cells read live); this
    // reports the damage and resumes like 'castle go'. Intact or unseen:
    // nothing changes.
    // Any castle, complete or not (owner 2026-11-17): repair is maintenance.
    if (!castleMod.siteLoaded(bot, st)) return `castle at ${at(st.site)}: too far to see the damage — bring me near it and say castle repair`
    const by = castleMod.progressByKind(bot, st)
    const dmg = damageOf(by)
    const ring = st.phase === 'complete' ? castleMod.fenceStatus(bot, st, by) : null
    const u = castleMod.upkeep(bot, ctx, st, Date.now(), true)
    const extra = u.holes || u.clutter ? `; floor cells ${u.holes}, clutter ${u.clutter}${ctx.castleLitter?.partial ? ' (partial)' : ''}` : ''
    if (!dmg && !extra && !ring?.missing) return `castle at ${at(st.site)} is intact — nothing to repair`
    const dry = typeof st.status === 'string' && st.status.startsWith('no wood') ? `; ${st.status}` : ''
    // idkcraft-fuja: the owner's explicit repair order reopens every
    // retired-but-open plan cell but a protected one (the automatic path
    // only reopens transient ones on a tidy return) — a fresh strike
    // ladder now.
    let reopened = 0
    try { reopened = castleMod.reopenRepairs(bot, ctx, st, false) || 0 } catch (_) { /* best-effort */ }
    if (st.phase === 'complete') castleMod.manualTidy(st, true, true, report, bot.time?.timeOfDay)
    castleMod.clearRepairYield(ctx) // h0lo.47: the owner's order overrides the repair yield
    try { taskMod.clearTaskParks(ctx) } catch (_) { /* resume best-effort */ }
    // The owner may just have filled the chest: the fetch retries now, not
    // after the CASTLEFETCH_RETRY_MS hold.
    if (ctx.stepFail && typeof ctx.stepFail === 'object') delete ctx.stepFail.castlefetch
    st.parked = false
    ticker.saveMemory()
    ticker.work('castle')
    const wood = ring?.missing || dmg?.kinds.some((k) => WOOD_KINDS.has(k)) ? ' — drop logs in the castle chest to speed it up' : ''
    // idkcraft-v0vy revmux 01 minor: when the only damage left sits on
    // protected-retired cells (never reopened), 'repairing' is a lie —
    // say so instead of resuming into another silent stall.
    try {
      const blocked = st.blocked && typeof st.blocked === 'object' ? Object.values(st.blocked) : []
      const onlyProtected = reopened === 0 && blocked.length > 0 &&
        blocked.every((e) => e && e.retired === true && /^protected/.test(String(e.why || '')))
      if (onlyProtected && !extra && dmg && !ring?.missing) return `castle at ${at(st.site)}: ${dmg.line} — all on protected ground, nothing to repair`
    } catch (_) { /* honest-line best-effort */ }
    return `castle: ${dmg ? dmg.line : 'walls intact'}${ring?.line ? '; ' + ring.line : ''}${extra}; repairing${wood}${dry}`
  }
  if (cmd === 'castle stop') {
    delete st.pendingMaintenance
    castleMod.manualTidy(st, false)
    st.parked = true
    // Owner takes over (vmzq.3): drop any L2 episode with it, or the
    // auto-resume timer would unpark an owner-stopped castle.
    st.taskPark = null
    // (vmzq.21) an owner park is not a plan-B switch: no auto-expiry.
    st.planb = null
    ticker.saveMemory()
    try { taskMod.resetTask(ctx, 'stop') } catch (_) { /* task reset best-effort */ }
    return 'castle parked — say castle go to resume'
  }
  if (cmd === 'castle go') {
    castleMod.manualTidy(st, false)
    // Owner resume (vmzq.3): clears the L2 episode (plus any house one —
    // the owner spoke) with the parked flag; the clock resets via work().
    try { taskMod.clearTaskParks(ctx) } catch (_) { /* resume best-effort */ }
    st.parked = false
    ticker.saveMemory()
    ticker.work('castle')
    return 'castle resumed'
  }
  if (cmd === 'castle tidy') {
    // g0z.62: 'castle go' plus a stale visit stamp — the tidy trip starts
    // on the next day tick instead of after CASTLE_TIDY_MS.
    if (st.phase !== 'complete') return 'the castle is not finished yet — say castle go to resume'
    // The trip rides the cadence (tidyDue): with CASTLE_TIDY_MS=0 a stale stamp starts nothing, so say so.
    if (!(castleMod.tidyMs() > 0)) return 'castle tidy is off (CASTLE_TIDY_MS=0) — bring me near the castle and say castle repair'
    try { taskMod.clearTaskParks(ctx) } catch (_) { /* resume best-effort */ }
    st.parked = false
    st.visitedAt = 0
    const waiting = castleMod.manualTidy(st, true, false, report, bot.time?.timeOfDay)
    ctx.tidyLegMs = 0 // revmux 03: a forced trip gets the full TIDY_TRIP_MS
    castleMod.clearRepairYield(ctx) // h0lo.88: the order overrides the repair yield, as castle repair does
    ticker.saveMemory()
    ticker.work('castle')
    return waiting ? 'castle: waiting for daylight to tidy it' : 'castle: going to tidy it'
  }
  if (cmd === 'castle forget') {
    ticker.setCastle(null)
    const back = ctx.castle ? `; back to my castle at ${at(ctx.castle.site)}` : ''
    return `${blueprint.nounOf(st.blueprintVersion)} at ${at(st.site)} forgotten — the blocks stay${back}`
  }
  if (cmd === 'castle upgrade') {
    // Stairs relay (g0z.48): a complete older castle re-enters 'body' on
    // the current blueprint — no prep, fresh blocked keys, the residence
    // stays. The tail re-completes it once the converted cells are laid.
    if (st.upgrade && st.phase !== 'complete') return 'already upgrading the castle — say castle for progress'
    if (st.phase !== 'complete') return 'the castle is not finished yet — upgrade needs a complete castle'
    const from = blueprint.blueprintOf(st.blueprintVersion).version
    if (from >= blueprint.BLUEPRINT_VERSION) return `the castle is already on the latest blueprint (v${blueprint.BLUEPRINT_VERSION})`
    st.blueprintVersion = blueprint.BLUEPRINT_VERSION
    st.phase = 'body'
    st.blocked = {}
    st.upgrade = { from, at: Date.now() }
    // An explicit order resumes (the 'castle go' shape): a parked castle
    // would otherwise answer 'upgrading' and stand still.
    try { taskMod.clearTaskParks(ctx) } catch (_) { /* resume best-effort */ }
    st.parked = false
    // The setCastle seam on the same object: scratch reset + save + a
    // fresh task clock; residence and site stay.
    ticker.setCastle(st)
    ticker.work('castle')
    return `upgrading the castle to stair blocks: ~${stairsTotal(st)} steps, I keep sleeping inside`
  }
  return 'try: castle, castle adopt [N], castle stop, castle go, castle repair, castle tidy, castle forget, castle upgrade'
}

// jr2.2: an order takes the body even at night — the server ignores
// movement from a sleeping player until the client sends leave-bed, which
// only bot.wake() sends (revmux 01-review). Awake bots pass through.
function wakeBody(bot) {
  try {
    if (!bot || !bot.isSleeping || typeof bot.wake !== 'function') return
  } catch (_) { return }
  void (async () => { try { await bot.wake() } catch (_) { /* already awake: the event won */ } })()
}

module.exports = { fixTypo, handleChat, advancePendingSearch, clearPendingSearch, startBlockOrder, answerFound, resSubmerged, wakeBody, castleSite, startStandaloneCastleSearch }
