'use strict'

// Step completion protocol (idkcraft-oqul.6): a behaviour ends its goal
// step with ctx.stepStatus = 'done' | 'failed:<reason>'. New writes and
// parses go through here; existing ones move over when a PR touches the
// file. Same strings as the raw writes.
//
// Step identity (idkcraft-oqul.7): ctx.stepGen bumps whenever a new step
// instance starts (decide's fresh pick, an order/stop reset, a death, a
// retreat chain taking the step). An async op captures stepGen(ctx) when it
// starts and passes it to stepDone/stepFailed; a completion whose gen no
// longer matches belongs to a step that is gone and is dropped (counted +
// logged). Opt-in: no gen passed = written as before.

const metrics = require('./metrics')

const FAILED = 'failed:'

function stepGen(ctx) {
  return (ctx && ctx.stepGen) | 0
}

function nextStepGen(ctx) {
  ctx.stepGen = stepGen(ctx) + 1
}

// True (and counted) when a captured gen no longer matches the step.
function stale(ctx, gen) {
  if (gen === undefined || gen === stepGen(ctx)) return false
  const step = String((ctx && ctx.step) || 'none')
  try { metrics.stepStaleCompletions.inc({ step }) } catch (_) { /* metric best-effort */ }
  try { console.log(`step stale-completion dropped step=${step} gen=${gen} now=${stepGen(ctx)}`) } catch (_) { /* log best-effort */ }
  return true
}

function stepDone(ctx, gen) {
  if (stale(ctx, gen)) return false
  ctx.stepStatus = 'done'
  return true
}

function stepFailed(ctx, reason, gen) {
  if (stale(ctx, gen)) return false
  ctx.stepStatus = FAILED + reason
  return true
}

// 'failed:x' -> 'x' ('failed:' -> ''), anything else -> null.
function failReason(status) {
  return typeof status === 'string' && status.startsWith(FAILED) ? status.slice(FAILED.length) : null
}

function isFinished(status) {
  return status === 'done' || failReason(status) !== null
}

// f3s: repeat step-change chats throttled (Paper kicks past ~10 rapid lines,
// and a flip-flopping menu re-decides every tick: the assayed kick shape is
// 2-3 steps alternating, so each line is rate-limited independently — comparing
// only to the last line would still let A,B,A,B through). The same line chats
// at most every 10 s; a line never chatted (or silent >10 s) always passes.
// The console keeps every transition. First chat per ctx always passes. Same
// timestamp style as explore's departure throttle. Moved from goal.js
// (idkcraft-oqul.11) so forage needs no arbiter; goal.js re-exports it.
const STEP_CHAT_SAME_MS = 10000
function chatStep(bot, ctx, line) {
  const now = Date.now()
  let seen = null
  try { seen = ctx && ctx.stepChat } catch (_) { seen = null }
  const prev = seen ? seen[line] : undefined
  if (typeof prev === 'number' && now - prev < STEP_CHAT_SAME_MS) return false
  try { if (ctx) { (ctx.stepChat = ctx.stepChat || {})[line] = now } } catch (_) { /* stamp best-effort */ }
  try { bot.chat(line) } catch (_) { /* chat best-effort */ }
  return true
}

// Stable order identity (R2 core-1): re-arms replace the order object
// mid-order (home.js exit start/reseek/fail), so object identity alone
// would read every re-arm as a replaced order and reset the stall clock.
// The stamp is allocated per object, carried across re-arms, and stored
// as orderRef at baseline; a genuinely new order object gets a fresh one.
// Moved from task.js (idkcraft-oqul.11) so home.js needs no task loop;
// task.js re-exports both.
const orderStamps = new WeakMap()
let orderStampSeq = 0
function orderStamp(o) {
  try {
    if (!o || typeof o !== 'object') return null
    let s = orderStamps.get(o)
    if (typeof s !== 'number') {
      s = ++orderStampSeq
      orderStamps.set(o, s)
    }
    return s
  } catch (_) {
    return null
  }
}
function carryOrderStamp(from, to) {
  try {
    if (!from || typeof from !== 'object' || !to || typeof to !== 'object' || from === to) return
    const s = orderStamp(from)
    if (typeof s === 'number') orderStamps.set(to, s)
  } catch (_) { /* carry best-effort */ }
}

// Idle running step (owner 2026-11-19, prod bot5: 1038 ticks explore
// 'running' with no goal, no path, no motion; bot2 750 castlefetch): a work
// step that holds 'running' with no pathfinder goal, no motion and no own
// wait reason (ctx.idleWhy, dig, window, builder/mine, a reflex) for
// IDLE_RUN_MS fails 'no-target', so decide re-picks instead of standing.
// Called once per goal-fsm dispatch, after the behaviour ran.
const IDLE_RUN_MS = 30000
const IDLE_RUN_MOVE = 4 // blocks: water drift is not progress
const IDLE_RUN_EXEMPT = new Set(['rest', 'stay', 'shelter'])
function resetIdleRun(ctx) { ctx.idleRun = null }
// h0lo.79: standing inside a reached goal (prod: castlefetch/gohome 'goal-idle:reached'
// for minutes). The behaviour gets one tick after arrival to act; still standing
// in the same reached goal on a later dispatch fails the step so decide re-picks.
// The short floor covers async arrival ops (door toggle cooldown 2 s, chest open);
// any ctx.*InFlight op holds the step.
const REACHED_IDLE_MS = 3000
function anyInFlight(ctx) {
  for (const k in ctx) if (k.endsWith('InFlight') && ctx[k]) return true
  return false
}
// Progress signal for stand-in-place work (farm tills/plants/harvests from one
// stance): an inventory change or a change of the step's phase restarts the
// window; a step state marked busy (ctx[step].busy) holds outright.
function workSig(bot, ctx) {
  let s = ''
  try { for (const it of bot.inventory.items()) s += `${it.type}:${it.count},` } catch (_) { /* no inventory */ }
  const st = ctx[ctx.step]
  return `${s}|${st && typeof st === 'object' ? st.phase || '' : ''}|${nearUpdates(bot)}`
}
// Block changes within reach of the bot (till, place, break, harvest), counted
// by a listener installed once per bot.
function nearUpdates(bot) {
  try {
    if (!bot._nearUpdates && typeof bot.on === 'function') {
      bot._nearUpdates = { n: 0 }
      bot.on('blockUpdate', (_old, nb) => {
        const p = bot.entity && bot.entity.position
        const q = nb && nb.position
        if (p && q && Math.abs(p.x - q.x) <= 6 && Math.abs(p.y - q.y) <= 6 && Math.abs(p.z - q.z) <= 6) bot._nearUpdates.n++
      })
    }
    return bot._nearUpdates ? bot._nearUpdates.n : 0
  } catch (_) { return 0 }
}
function stepBusy(ctx) {
  const st = ctx[ctx.step]
  return !!(st && typeof st === 'object' && st.busy)
}
function reachedGoal(bot, pf, p) {
  try {
    const g = pf.goal
    return !!g && !g.entity && typeof g.isEnd === 'function' && !!g.isEnd({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
  } catch (_) { return false }
}
function idleRunGuard(bot, ctx, now = Date.now(), onIdle) {
  try {
    const p = bot.entity && bot.entity.position
    const pf = bot.pathfinder
    // A reached route inherited from rest can block every fleet prep probe.
    // Preserve the castle step and its own arrival operations.
    const orphan = ctx.step === 'castle' && ctx.castle?.fleetProject && ctx.castle.phase === 'prep' &&
      !ctx.lastGoalKey && pf?.goal && pf.goal !== ctx.castleGoal && !ctx.fleetCastleWalk &&
      !ctx.castleCarry && !ctx.castlePickup && !ctx.retreat && (!ctx.idleWhy || ctx.idleWhy === 'fleet-prep-wait')
    const still = ctx.work && ctx.stepStatus === 'running' && ctx.step && !IDLE_RUN_EXEMPT.has(ctx.step) && p &&
      pf && !(typeof pf.isMoving === 'function' && pf.isMoving()) &&
      (!ctx.idleWhy || orphan) && !(ctx.step === 'castle' && ctx.castleFlight) && !bot.targetDigBlock && !bot.currentWindow && !bot._build && !bot._mine &&
      !(ctx.recovery && ctx.recovery.action)
    // castle: its prep/place ops run between ticks in the reached stance (matrix prep rows; h0lo.78 owns it).
    if (still && (ctx.step !== 'castle' || orphan) && reachedGoal(bot, pf, p)) {
      resetIdleRun(ctx)
      if (anyInFlight(ctx) || stepBusy(ctx)) {
        if (orphan) ctx.reachedIdle = null
        return false
      }
      const q = ctx.reachedIdle
      const sig = workSig(bot, ctx)
      if (!q || q.step !== ctx.step || q.gen !== stepGen(ctx) || q.goal !== pf.goal || q.sig !== sig) {
        ctx.reachedIdle = { step: ctx.step, gen: stepGen(ctx), goal: pf.goal, since: now, sig }
        return false
      }
      if (now - q.since < (orphan ? IDLE_RUN_MS : REACHED_IDLE_MS)) return false
      if (orphan) {
        ctx.reachedIdle = null
        pf.setGoal(null)
        console.log('fleet prep released stale reached goal')
        return false
      }
      ctx.reachedIdle = null
      console.log(`idle running step=${ctx.step} in reached goal -> failed:goal-reached-idle`)
      try { pf.setGoal(null) } catch (_) { /* goal clear best-effort */ }
      ctx.lastGoalKey = ''
      stepFailed(ctx, 'goal-reached-idle')
      return true
    }
    ctx.reachedIdle = null
    const idle = still && pf.goal == null
    const r = ctx.idleRun
    if (!idle) { resetIdleRun(ctx); return false }
    if (!r || r.step !== ctx.step || r.gen !== stepGen(ctx) || Math.hypot(p.x - r.x, p.y - r.y, p.z - r.z) > IDLE_RUN_MOVE) {
      ctx.idleRun = { step: ctx.step, gen: stepGen(ctx), since: now, x: p.x, y: p.y, z: p.z }
      return false
    }
    if (now - r.since < IDLE_RUN_MS) return false
    if (onIdle?.(bot, ctx, now)) {
      resetIdleRun(ctx)
      return false
    }
    console.log(`idle running step=${ctx.step} for=${Math.round((now - r.since) / 1000)}s -> failed:no-target`)
    resetIdleRun(ctx)
    ctx.lastGoalKey = '' // the next pick re-issues its goal
    stepFailed(ctx, 'no-target')
    return true
  } catch (_) { return false }
}

module.exports = { idleRunGuard, resetIdleRun, IDLE_RUN_MS, stepDone, stepFailed, failReason, isFinished, stepGen, nextStepGen, stale, chatStep, STEP_CHAT_SAME_MS, orderStamp, carryOrderStamp }
