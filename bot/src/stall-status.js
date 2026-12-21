'use strict'

const worker = require('./worker')
const fleet = require('./fleet-castle')
const { stepGen, failReason } = require('./step')
const { timeWord } = require('./site')

const WAIT_MS = 30_000
const CHAT_MS = 5 * 60_000
const FRESH_MS = 15_000
const NEAR = 24
const MOVE = 0.75
const samples = new WeakMap()
const orderActions = new Set(['flat', 'deforest', 'bring', 'lead', 'comehome', 'gocastle'])
const workSources = new Set(['goal-fsm', 'fleet-prep-scout', 'jev-work-pending', 'quarry-return-owed'])
const urgent = new Set(['fight', 'flee', 'retreat', 'foodRecovery', 'chestSearch'])
const shelterActions = new Set(['stay', 'gohome', 'shelter', 'rest'])
const noRoute = new Set(['noPath', 'timeout'])
const unavailableQuarry = new Set(['no-source', 'source-scan-limit', 'no-outdoor-entrance', 'no-grounded-stance'])
const lines = {
  scouting: "I'm checking for a usable quarry route.",
  quarry: "I haven't found a usable quarry route.",
  stone: "I didn't find usable stone in the quarry.",
  quarryReturn: "My quarry exit is blocked.",
  surface: "I can't find a safe way back to the surface.",
  full: "My pack is full and I can't unload it right now.",
  protected: "The next prep work is blocked by protected ground.",
  route: "I can't find a way to my current target.",
  hold: "I'm waiting for a usable way to continue this job.",
  daylight: "I'm waiting for daylight.",
  rest: "I don't have a workable next step yet.",
  still: "I haven't made headway on my current job.",
}

function orderOf(ctx) {
  return ctx.comehome || ctx.gocastle || ctx.lead || ctx.bring || ctx.deforest || (ctx.flat && !ctx.flat.parked ? ctx.flat : null) ||
    (ctx.llmOrder?.explicit ? ctx.llmOrder : null) ||
    (ctx.taskPlanArgs?.by && ctx.taskPlanArgs.by !== 'self' ? ctx.taskPlanArgs : null) ||
    (ctx.home?.ownerRequestedBuild ? ctx.home : null)
}

function progress(ctx) {
  return [ctx.progressMarks, ctx.placedTotal, ctx.castle?.progress?.done, ctx.flat?.blocks,
    ctx.deforest?.cut, ctx.deforest?.stored, ctx.castleFetch?.dug]
}

function liveOperation(bot, ctx) {
  return bot.targetDigBlock || bot.currentWindow || bot._build || bot._mine || ctx.placeInFlight ||
    ctx.digInFlight || ctx.deforestFlight || ctx.castleFetchInFlight || ctx.stockpileInFlight ||
    ctx.craftInFlight || ctx.gearInFlight || ctx.equipInFlight || ctx.eatInFlight
}

function moved(from, to) {
  return Math.hypot(from.x - to.x, from.y - to.y, from.z - to.z) >= MOVE
}

function reasonFor(bot, ctx, decision, prep, now, order) {
  // The ticker's path log consumes idleWhy. The covered-return cooldown
  // keeps this exact failed step while dispatching idle instead of gocastle.
  const surfaceCooldown = decision.action === 'idle' && decision.source === 'goal-fsm' &&
    ctx.step === 'gocastle' && ctx.stepPick?.source === 'fleet-covered-return'
  const failure = decision.action === ctx.step || decision.source === 'fleet-prep-scout' || surfaceCooldown
    ? failReason(ctx.stepStatus) : null
  const capacity = ctx.castleAcquirePack
  const wait = workSources.has(decision.source) && !order && capacity?.project === ctx.castle &&
    capacity?.kinds?.[ctx.castleWord?.kind || 'stone']
  if (wait?.probeAt > now || failure === 'castlefetch-pack-full' || failure === 'pack-full' || prep?.reason === 'no-drop-room') return 'full'
  if (failure === 'quarry-return-blocked' || decision.source === 'quarry-return-owed') return 'quarryReturn'
  if (failure === 'castle-surface-route') return 'surface'
  if ((bot.pathfinder?.goal && noRoute.has(ctx.lastPathStatus)) || failure === 'unreachable' ||
      failure === 'cannot-reach-castle' || failure === 'castle-site-route') return 'route'
  if (prep?.state === 'searching') return 'scouting'
  if (failure === 'quarry-no-supply') return 'stone'
  if (unavailableQuarry.has(prep?.reason) || failure === 'quarry-no-entrance' || failure === 'quarry-no-stance') return 'quarry'
  if (decision.action === 'castle' && ctx.fleetPrepBlocked === ctx.castle &&
      / \(protected(?: [^)]+)?\); structure:/.test(ctx.castle?.status || '')) return 'protected'
  if (decision.action === ctx.step && ['fleet-prep-wait', 'fleet-covered-return'].includes(ctx.stepPick?.source)) return 'hold'
  if (decision.action === 'rest' || failure === 'no-target' || !ctx.step) return 'rest'
  return null
}

function nearbyPlayer(bot, p) {
  const normalize = name => String(name || '').replace(/^\./, '').toLowerCase()
  const owner = normalize(process.env.OWNER_USERNAME)
  const known = worker.botNames().map(normalize)
  return Object.entries(worker.players(bot)).some(([name, player]) => {
    const user = normalize(player?.username || name)
    const entity = player?.entity
    const q = entity?.position
    return q && entity.isValid !== false && (!owner || user === owner) &&
      !known.includes(user) && !known.includes(normalize(name)) &&
      Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z) <= NEAR
  })
}

function stagger(bot) {
  if (fleet.role(bot) === 'member') return fleet.memberIndex(bot) * 3_000
  let hash = 0
  for (const ch of bot.username || '') hash = (hash * 31 + ch.charCodeAt(0)) % 10
  return hash * 1_000
}

const IDLE_BEAT_MS = 60_000
const reasonClass = r => String(r).replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z-]+/g, '-')

function nobodyOnline(bot) {
  const known = worker.botNames().map(n => n.replace(/^\./, '').toLowerCase())
  return !Object.keys(worker.players(bot)).some(name => {
    const n = name.replace(/^\./, '').toLowerCase()
    return name !== bot.username && !known.includes(n) && !worker.isSwarmBot(name)
  })
}

function idleLog(bot, idle, secs) {
  if (secs < 1) return
  secs = Math.round(secs)
  console.log(`idle bot=${bot.username} reason=${idle.reason} secs=${secs} source=${idle.source} action=${idle.action} step=${idle.step} allowed=${idle.allowed}`)
  try { require('./metrics').idleSeconds.inc({ reason: idle.reason }, secs) } catch (_) { /* metrics best-effort */ }
}

// h0lo.1: one standing clock for EVERY decision source; measurement only.
// Each log line carries the seconds not yet reported (heartbeat or episode end).
function clock(bot, ctx, decision, now, prep, sample) {
  const p = bot.entity?.position
  let idle = sample.idle
  const marks = progress(ctx)
  const standing = p && !liveOperation(bot, ctx)
  const reason = standing && reasonClass(decision.action === 'fight' ? 'fight' : ctx.wait?.reason || prep?.reason ||
    reasonFor(bot, ctx, decision, prep, now, orderOf(ctx)) || `undeclared-${decision.source}`)
  // h0lo.13: an owner come-home / go-castle order holding on arrival is a stay order.
  const ownerStay = ctx.comehome?.phase === 'hold' || ctx.gocastle?.phase === 'hold'
  const allowed = standing && (bot.isSleeping || ctx.paused || ownerStay || nobodyOnline(bot)) ? 1 : 0
  if (idle && (!standing || moved(idle.origin, p) || marks.some((n, i) => n !== idle.marks[i]))) {
    idleLog(bot, idle, (idle.last - idle.reported) / 1000)
    idle = null
  } else if (idle && (reason !== idle.reason || allowed !== idle.allowed)) {
    // Still standing, only the class changed: the gap up to now belongs to the old class.
    idleLog(bot, idle, (now - idle.reported) / 1000)
    idle = { ...idle, reported: now, reason }
  }
  if (!standing) { sample.idle = null; return }
  if (!idle) idle = { since: now, reported: now, origin: { x: p.x, y: p.y, z: p.z }, marks, reason }
  Object.assign(idle, { last: now, source: decision.source, action: decision.action, step: ctx.step || '-', allowed })
  if (now - idle.reported >= IDLE_BEAT_MS) {
    idleLog(bot, idle, (now - idle.reported) / 1000)
    idle.reported = now
  }
  sample.idle = idle
}

function observe(bot, ctx, decision, now, prep = null, quiet = false) {
  const sample = samples.get(ctx) || { lastSpoken: -Infinity }
  try { clock(bot, ctx, decision, now, prep, sample) } catch (_) { /* the idle meter never affects chat or dispatch */ }
  samples.set(ctx, sample)
  const p = bot.entity?.position
  const order = orderOf(ctx)
  const work = !ctx.paused && !urgent.has(decision.action) && (ctx.work || order) &&
    (workSources.has(decision.source) || orderActions.has(decision.action))
  const time = timeWord(bot)
  const night = work && shelterActions.has(decision.action) && (time === 'night' || time === 'dusk')
  if (!p || !work || liveOperation(bot, ctx)) {
    sample.wait = null
    samples.set(ctx, sample)
    return
  }
  const marks = progress(ctx)
  let wait = sample.wait
  if (!wait || now - wait.at > FRESH_MS || order !== wait.order || ctx.castle !== wait.castle || ctx.home !== wait.home ||
      bot.game?.dimension !== wait.dimension || moved(wait.origin, p) || marks.some((n, i) => n !== wait.marks[i]) ||
      night !== wait.night) {
    wait = { since: now, origin: { x: p.x, y: p.y, z: p.z }, spoken: new Set(), order, castle: ctx.castle, home: ctx.home,
      dimension: bot.game?.dimension, marks, night }
  }
  const reason = night ? 'daylight' : reasonFor(bot, ctx, decision, prep, now, order)
  Object.assign(wait, { reason, at: now, gen: stepGen(ctx), step: ctx.step, status: ctx.stepStatus,
    source: ctx.stepPick?.source, goal: bot.pathfinder?.goal, path: ctx.lastPathStatus })
  sample.wait = wait
  samples.set(ctx, sample)
  const key = reason || 'still'
  if (quiet || night || now - wait.since < WAIT_MS || now - sample.lastSpoken < CHAT_MS ||
      wait.spoken.has(key) || typeof bot.chat !== 'function') return
  if (!nearbyPlayer(bot, p)) {
    wait.audienceSince = null
    return
  }
  // Stagger the first message even when someone arrives after the whole
  // fleet has already been standing for minutes.
  if (wait.audienceSince == null || now - wait.audienceCheckedAt > FRESH_MS) wait.audienceSince = now
  wait.audienceCheckedAt = now
  if (now - wait.audienceSince < stagger(bot)) return
  bot.chat(lines[key])
  wait.spoken.add(key)
  sample.lastSpoken = now
}

function status(bot, ctx, now) {
  const wait = samples.get(ctx)?.wait
  const p = bot.entity?.position
  if (!wait || !p || ctx.paused || (!ctx.work && !orderOf(ctx)) || orderOf(ctx) !== wait.order ||
      ctx.castle !== wait.castle || ctx.home !== wait.home || bot.game?.dimension !== wait.dimension || now - wait.at > FRESH_MS ||
      ctx.step !== wait.step || stepGen(ctx) !== wait.gen || ctx.stepStatus !== wait.status ||
      ctx.stepPick?.source !== wait.source || bot.pathfinder?.goal !== wait.goal || ctx.lastPathStatus !== wait.path || moved(wait.origin, p) ||
      progress(ctx).some((n, i) => n !== wait.marks[i]) || liveOperation(bot, ctx) ||
      (wait.night && timeWord(bot) === 'day')) return null
  if (wait.reason === 'rest' && ctx.step === 'rest') return null // the status header already says this
  return lines[wait.reason] || (now - wait.since >= WAIT_MS ? lines.still : null)
}

// h0lo.4: the live standing episode (task.js genericTick reads it), or null.
// Rechecked against the body now: the sample is from the last tick's end.
function standing(ctx, bot) {
  const idle = samples.get(ctx)?.idle
  const p = bot?.entity?.position
  return idle && p && !liveOperation(bot, ctx) && !moved(idle.origin, p) ? idle : null
}

module.exports = { observe, status, standing }
