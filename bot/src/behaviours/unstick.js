'use strict'

// V2 path recovery reuses the local menu before one optional navigation plan.
const Vec3 = require('vec3')
const esc = require('./castlerecovery')
const body = require('../body')
const stuck = require('../stuck')
const { goals } = require('mineflayer-pathfinder')
const { failReason, stepFailed, stepGen } = require('../step')
const { voxelSlice, LEGEND } = require('../stall-state')
const litter = require('../litter')
const { natural } = require('./util')

const MAX_CALLS = 1
const NOPATH_TICKS = 10
const COOLDOWN_MS = 300000
const EPISODE_MS = 180000
const WAIT_MS = 10000
const BOXED_MS = 120000
const DANGEROUS_FLOOR = /^(magma_block|cactus|campfire|soul_campfire|pointed_dripstone|sweet_berry_bush|powder_snow)$/
// h0lo.70: the model may edit terrain through the guarded castlerecovery primitives.
const SAFE_OPS = new Set(['walk_to', 'dig', 'place', 'wait'])
// h0lo.70 deterministic rungs before the model: an editing walk to the goal
// (Baritone digs, pillars and bridges; placed scaffold lands in the litter
// ledger and the tidy step digs it back), then sideways detours.
const EDIT_MS = 30000
const DETOUR_MS = 25000
const DETOURS = [16, -16, 32]
const OWNER_LINE_MS = 3600000
const DESCEND_DY = 6
const stranded = require('../stranded')
const ownerLines = new Map()
const SYSTEM = 'You unstick a Minecraft bot whose pathfinder cannot reach its goal. Answer with JSON only: ' +
  '{"plan":[{"op":"walk_to","x":0,"y":0,"z":0},{"op":"dig","x":0,"y":0,"z":0},{"op":"place","item":"name","x":0,"y":0,"z":0},{"op":"wait","s":3}]} ' +
  `with at most ${esc.ESC_MAX_STEPS} steps, all within ${esc.ESC_RANGE} blocks of the bot. An editing walk and detours already ran: ` +
  'dig through, or place carried blocks to bridge or pillar, toward the target. Coordinates are block coordinates; walk_to targets the feet cell.'
const NOOP = Object.freeze({ done: () => false, findItem: () => null, own: () => {} })
const sessions = new WeakMap()
const key = (p) => `${p.x},${p.y},${p.z}`
const floor = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })

function on() {
  return process.env.BOT_BODY === 'baritone'
}
function modelEnabled(ctx) {
  return /^(1|true|yes)$/i.test(String(process.env.LLM_ESCALATION || '')) && !!esc.escalator(ctx)
}
function state(ctx) {
  let s = sessions.get(ctx)
  if (!s) { s = { trials: new Map(), nopath: 0, goal: null, episode: null }; sessions.set(ctx, s) }
  return s
}
// An XZ-only goal (flat travel, an unloaded castle entrance) takes the feet height.
function goalPos(g, bot) {
  const y = Number.isFinite(g?.y) ? g.y : bot?.entity?.position?.y
  return g && !g.mine && [g.x, y, g.z].every(Number.isFinite) ? floor({ x: g.x, y, z: g.z }) : null
}
function dimension(bot) { return bot.game?.dimension }
// h0lo.73: owner orders run the same ladder; the order name stands in for the step.
function orderStep(ctx) {
  return ctx.comehome ? 'comehome' : ctx.gocastle ? 'gocastle' : ctx.lead ? 'lead' : ctx.bring ? 'bring'
    : ctx.flat && !ctx.flat.parked ? 'flat' : null
}
function stepOf(ctx) { return orderStep(ctx) || ctx.step }
function blocked(ctx) {
  return (!ctx.work && !orderStep(ctx)) || ctx.paused ||
    ctx.inShelter || ctx.breath || quarryBusy(ctx) || ctx.lastDecision?.action === 'fight'
}
function quarryBusy(ctx) {
  return !!(ctx.castleFetchMine || ctx.castleFetch?.quarryTrip?.mode || require('../castle-quarry').supplyApproachActive(ctx))
}
function sameStep(bot, ctx, ep) {
  return !ep.cancelled && !blocked(ctx) && stepOf(ctx) === ep.step && stepGen(ctx) === ep.gen && dimension(bot) === ep.dimension
}
function live(bot, ctx, ep) {
  return sameStep(bot, ctx, ep) && (!bot.pathfinder.goal || bot.pathfinder.goal === ep.goal)
}
function isUnreachable(ctx) { return failReason(ctx.stepStatus) === 'unreachable' }
function trialFor(bot, ctx, s, goal, now) {
  const p = bot.entity.position
  if (!s.anchor || s.dimension !== dimension(bot) || Math.hypot(p.x - s.anchor.x, p.y - s.anchor.y, p.z - s.anchor.z) >= 3) {
    s.anchor = { x: p.x, y: p.y, z: p.z }
    s.dimension = dimension(bot)
    s.trials.clear()
  }
  const id = `${stepOf(ctx)}:${key(goal)}`
  let t = s.trials.get(id)
  const order = orderStep(ctx) ? ctx[orderStep(ctx)] : null // a reissued order gets a fresh budget
  if (!t || t.order !== order || (!t.sent && now - t.at >= COOLDOWN_MS)) {
    if (s.trials.size >= 24) s.trials.delete(s.trials.keys().next().value)
    t = { attempts: new Map(), at: now, order }
    s.trials.set(id, t)
  }
  return t
}
function end(bot, ctx, s, ep, outcome) {
  if (s.episode !== ep) return
  ep.cancelled = true
  ctx.unstickLadder = false
  ctx.unstickRestore = false
  s.episode = null
  s.nopath = 0
  ctx.unstickNoEdit = false
  if (ep.goal && bot.pathfinder.goal === ep.goal) bot.pathfinder.setGoal(null)
  if ((outcome === 'reached' || outcome === 'repositioned' || outcome === 'descend') && isUnreachable(ctx)) ctx.stepStatus = 'running'
  console.log(`escalation target=${key(ep.target)} step=${ep.step} trigger=${ep.trigger} call=${ep.calls} plan=${ep.plan || '[]'} outcome=${outcome}`)
}

// Keep outcomes if the watchdog preempts the body and later reissues the
// same work from the same pocket. Its new step generation still invalidates
// any asynchronous action or answer from the old attempt.
function suspend(bot, ctx) {
  const s = sessions.get(ctx)
  const ep = s?.episode
  if (!ep) return
  if (ep.phase === 'model') {
    end(bot, ctx, s, ep, 'preempted')
    return
  }
  s.episode = null
  ctx.unstickNoEdit = false
  if (ctx.stuck !== ep.stuck) return
  if (ep.local.goal && bot.pathfinder.goal === ep.local.goal) bot.pathfinder.setGoal(null)
  stuck.clearStuck(ctx)
}
// Called only when the normal noPath reaction actually drops this goal.
// The first such verdict goes back to ordinary work to try a different path.
function noteUnreachable(bot, ctx, goal) {
  const target = goalPos(goal, bot)
  if (!on() || !target || !bot.entity || blocked(ctx)) return
  const s = state(ctx)
  trialFor(bot, ctx, s, target, Date.now()).pathFailed = true
}
function observe(bot, ctx, ep) {
  return {
    goal: `reach the ${ep.step} step target`, trigger: ep.trigger,
    target: ep.target, bot: floor(bot.entity.position),
    bot_grid: voxelSlice(bot, ctx), legend: LEGEND,
    inventory: (bot.inventory.items() || []).map((it) => `${it.name}x${it.count}`),
    history: [...ep.local.attempts].map(([action, out]) => `local ${action} -> ${out}`).concat(ep.history).slice(-12),
  }
}
function note(ep, o, r) {
  ep.history.push(`${esc.primText(o)} -> ${r}`)
  console.log(`escalation primitive=${esc.primText(o)} result=${r}`)
}

// 'recover' runs the existing recovery executor; true owns the model tick.
function tick(bot, ctx, preempt = false) {
  if (!on() || !bot.entity || !bot.pathfinder || preempt || blocked(ctx)) {
    suspend(bot, ctx)
    return false
  }
  const s = state(ctx), now = Date.now()
  let ep = s.episode
  if (ep?.phase === 'local') {
    if (!sameStep(bot, ctx, ep) || (!ep.local.result && ctx.stuck !== ep.stuck)) {
      suspend(bot, ctx)
      return false
    }
    if (!ep.local.result) return 'recover'
    if (ep.local.result === 'progress') {
      ep.local.result = null
      if (isUnreachable(ctx)) ctx.stepStatus = 'running'
      s.episode = null
      ctx.unstickNoEdit = false
      return false
    }
    return modelTick(bot, ctx, s, ep, now)
  }
  if (ep) {
    if (!live(bot, ctx, ep)) { end(bot, ctx, s, ep, 'preempted'); return false }
    if (now - ep.started >= EPISODE_MS || (ep.pending && now - ep.waitAt >= WAIT_MS)) return giveUp(bot, ctx, s, ep, 'timeout')
    return run(bot, ctx, s, ep, now)
  }
  if (bot.pathfinder.goal?.mine || ctx.recovery) return false
  const activeGoal = bot.pathfinder.goal
  const g = goalPos(activeGoal, bot)
  s.nopath = g && ctx.lastPathStatus === 'noPath'
    ? (s.goal?.gen === stepGen(ctx) && key(s.goal.pos) === key(g) ? s.nopath : 0) + 1
    : 0
  if (g) s.goal = { pos: g, gen: stepGen(ctx), goal: activeGoal }
  const remembered = s.goal?.gen === stepGen(ctx) ? s.goal : null
  // Let ledger tidy count its own failed walks and heal use unreachable.
  // Neither no-edit approach may turn into an edit or detour after goal clear.
  if ((ctx.step === 'tidy' || ctx.step === 'heal') && !orderStep(ctx) &&
      (activeGoal || remembered?.goal)?.tidyWalk && !require('../house-priority').orderOwnsStep(ctx, ctx.step)) {
    s.nopath = 0
    return false
  }
  const target = goalPos(ctx.stuck?.goal) || remembered?.pos
  // Castle cells have their own 8hx3 episode; the castle step escalates here
  // only when the bot itself has not moved a block for BOXED_MS (prod
  // 2026-11-09: boxed in on the wall top, every cell noPath, 35+ min).
  const p = bot.entity.position
  if (!s.moved || Math.hypot(p.x - s.moved.x, p.y - s.moved.y, p.z - s.moved.z) >= 1) s.moved = { x: p.x, y: p.y, z: p.z, at: now }
  const boxed = now - s.moved.at >= BOXED_MS
  const step = stepOf(ctx)
  if (!target || !step || (step === 'castle' && !boxed) || esc.busy(ctx)) return false
  if (!ctx.stuck && !isUnreachable(ctx) && s.nopath === 0) return false
  const local = trialFor(bot, ctx, s, target, now)
  const why = ctx.stuck ? 'stuck' : isUnreachable(ctx) ? 'unreachable' : s.nopath >= NOPATH_TICKS || local.pathFailed ? 'nopath' : null
  if (!why) return false
  // The ordered fill belongs to ordinary recovery. Never grant edits to a local trial.
  if (step === 'flat' && require('./recover').pillarReady(ctx) && require('../apron-exit').flatFill(bot, ctx, floor(p)) &&
      bot.inventory?.items().some(i => i.count > 0 && (i.name === 'dirt' || i.name === 'cobblestone'))) {
    if (!ctx.stuck && !stuck.request(bot, ctx, 'work-recovery', target, key(target))) return false
    return 'recover'
  }
  if (local.sent) {
    if (goalPos(ctx.stuck?.goal)) stuck.clearStuck(ctx)
    return false
  }
  ep = { generic: true, trigger: why, target, step, order: !!orderStep(ctx), dug: [], cell: floor(bot.entity.position), castle: ctx.castle || null,
    originalGoal: remembered && key(remembered.pos) === key(target) ? remembered.goal : null,
    dimension: dimension(bot), gen: stepGen(ctx), calls: 0, history: [], pending: false, goal: null, local }
  ep.live = () => live(bot, ctx, ep)
  if (local.result === 'exhausted') {
    if (ctx.stuck) stuck.clearStuck(ctx)
    return modelTick(bot, ctx, s, ep, now)
  }
  if (!ctx.stuck && !stuck.request(bot, ctx, 'work-recovery', target, key(target))) return false
  ep.stuck = ctx.stuck
  ep.phase = 'local'
  s.episode = ep
  ctx.unstickNoEdit = true
  console.log(`unstick local target=${key(target)} step=${ep.step} trigger=${why} attempts=${local.attempts.size}`)
  return 'recover'
}

function localTrial(ctx) { return sessions.get(ctx)?.episode?.local }

function modelTick(bot, ctx, s, ep, now) {
  s.episode = null
  ctx.unstickNoEdit = false
  if (ep.local.sent) return false
  ep.phase = 'model'
  ctx.unstickLadder = true // read by litter.js: ladder scaffold is temporary even in a build step
  ep.started = now
  ep.modelStart = floor(bot.entity.position)
  ep.rungs = rungsFor(bot, ep)
  s.episode = ep
  body.claimBody(bot, ctx, ctx.body?.owner || 'work')
  bot.pathfinder.setGoal(null)
  console.log(`escalation target=${key(ep.target)} step=${ep.step} trigger=${ep.trigger} outcome=started`)
  return run(bot, ctx, s, ep, now)
}

function rungsFor(bot, ep) {
  const b = floor(bot.entity.position), t = ep.target
  const flat = t.x === b.x && t.z === b.z // straight up/down: detour along +x
  const dx = flat ? 1 : t.x - b.x, dz = flat ? 0 : t.z - b.z, len = Math.hypot(dx, dz)
  const out = [{ name: 'edit', ms: EDIT_MS, goal: () => ep.originalGoal || new goals.GoalBlock(t.x, t.y, t.z) }]
  for (const r of DETOURS) {
    const x = Math.round(b.x - (dz / len) * r), z = Math.round(b.z + (dx / len) * r)
    out.push({ name: `detour${r}`, ms: DETOUR_MS, detour: { x, z }, goal: () => new goals.GoalNearXZ(x, z, 2) })
  }
  return out
}

// One rung tick: true while it runs, 'arrived' at a detour point, false when spent.
function rungTick(bot, ctx, ep, now) {
  const r = ep.rung
  // An open own-break window softens Baritone's hard bans to costs: no editing walk under it.
  if (!r.at && r.name === 'edit' && ctx.ownBreakUntil > Date.now()) {
    console.log(`escalation rung=edit result=skipped-own-break target=${key(ep.target)}`)
    return false
  }
  if (!r.at) {
    r.at = now
    ep.goal = r.goal()
    ctx.lastPathStatus = 'none' // the next verdict belongs to this rung's goal
    body.claimBody(bot, ctx, ctx.body?.owner || 'work')
    bot.pathfinder.setGoal(ep.goal)
    console.log(`escalation rung=${r.name} target=${key(ep.target)} step=${ep.step}`)
    return true
  }
  const p = bot.entity.position
  if (r.detour && bot.entity.onGround && Math.hypot(p.x - r.detour.x, p.z - r.detour.z) <= 3) return 'arrived'
  const dropped = bot.pathfinder.goal !== ep.goal && !bot.pathfinder.isMoving()
  if (now - r.at < r.ms && !dropped && ctx.lastPathStatus !== 'noPath') return true
  console.log(`escalation rung=${r.name} result=${ctx.lastPathStatus === 'noPath' ? 'nopath' : dropped ? 'ended' : 'timeout'}`)
  if (bot.pathfinder.goal === ep.goal) bot.pathfinder.setGoal(null)
  ep.goal = null
  return false
}

// R5: the step fails unreachable (the arbiter picks other work this tick);
// the owner hears one short line per target per hour.
function giveUp(bot, ctx, s, ep, outcome) {
  // h0lo.82: perched high above a target every route refuses: get down first
  // (own scaffold dug, else the roof edge, else the fall); the step retries after.
  if (bot.entity.position.y - ep.target.y >= DESCEND_DY && stranded.force(bot, ctx, ep.target.y)) {
    end(bot, ctx, s, ep, 'descend')
    return true // hold the body this tick; stranded.tick owns it from the next
  }
  ep.local.sent = true
  const t = key(ep.target), now = Date.now()
  end(bot, ctx, s, ep, outcome)
  // An order keeps its own stall/finish path and line; failing the work step would hit a stale step.
  if (ep.order) return false
  stepFailed(ctx, 'unreachable', ep.gen)
  if (now - (ownerLines.get(t) || 0) >= OWNER_LINE_MS) {
    if (ownerLines.size >= 64) ownerLines.delete(ownerLines.keys().next().value)
    ownerLines.set(t, now)
    try { bot.chat(`${ep.step}: switching to other work, back to ${t} later`) } catch (_) { /* chat best-effort */ }
  }
  return false
}

// h0lo.73: after arrival, refill each cell the episode dug, bottom-up, with the
// same block from the pack or the nearest natural equivalent; best-effort.
const EQUIV = { stone: 'cobblestone', grass_block: 'dirt', podzol: 'dirt', mycelium: 'dirt', rooted_dirt: 'dirt', deepslate: 'cobbled_deepslate' }
function refillItem(bot, name) {
  const items = bot.inventory.items() || []
  const has = (n) => n && items.some((it) => it.name === n)
  if (has(name)) return name
  if (has(EQUIV[name])) return EQUIV[name]
  return items.find((it) => natural(it.name) && litter.SCAFFOLD.test(it.name))?.name || null
}
function restore(bot, ctx, s, ep, now) {
  const c = ep.dug.sort((a, b) => a.y - b.y).shift() // bottom-up: each refill rests on the one below
  // Only a real arrival refills; a reposition may need the opening again.
  if (!c || ep.done !== 'reached') { ctx.unstickRestore = false; end(bot, ctx, s, ep, ep.done); return false }
  const item = refillItem(bot, c.name)
  const o = { op: 'place', item: item || c.name, x: c.x, y: c.y, z: c.z }
  if (!item) { note(ep, o, 'refused:no-item'); return true }
  ctx.unstickRestore = true // read by litter.js: a refill is not scaffold for tidy to dig
  ep.pending = true; ep.waitAt = now
  esc.primitive(bot, ctx, ep, o, NOOP).then((r) => r, () => 'error').then((r) => {
    if (ep.cancelled) return
    ep.pending = false
    note(ep, o, `restore:${r}`)
  })
  return true
}

function run(bot, ctx, s, ep, now) {
  if (ep.waitUntil > now || ep.pending) return true
  if (ep.walk) {
    if (bot.pathfinder.isMoving()) return true
    const w = ep.walk
    ep.walk = null
    const arrived = bot.entity.onGround && key(floor(bot.entity.position)) === key(w)
    if (arrived) ep.arrived = true
    note(ep, w, arrived ? 'arrived' : 'not-arrived')
    if (ep.goal && bot.pathfinder.goal === ep.goal) bot.pathfinder.setGoal(null)
    ep.goal = null
  }
  const b = bot.entity.position, t = ep.target
  const feet = floor(b)
  const satisfied = typeof ep.originalGoal?.isEnd === 'function' ? ep.originalGoal.isEnd(feet) : key(feet) === key(t)
  if (ep.done) return restore(bot, ctx, s, ep, now)
  if (bot.entity.onGround && satisfied) { ep.done = 'reached'; return restore(bot, ctx, s, ep, now) }
  if (!ep.rung && ep.rungs?.length) ep.rung = ep.rungs.shift()
  if (ep.rung) {
    const r = rungTick(bot, ctx, ep, now)
    if (r === true) return true
    ep.rung = null
    if (r === 'arrived') { ep.done = 'repositioned'; return restore(bot, ctx, s, ep, now) }
    return true
  }
  if (ep.queue && ep.queue.length) {
    const o = ep.queue.shift()
    if (!SAFE_OPS.has(o.op)) {
      note(ep, o, 'refused:unknown-op')
      return true
    }
    if (o.op === 'walk_to' && DANGEROUS_FLOOR.test(bot.blockAt(new Vec3(o.x, o.y - 1, o.z))?.name || '')) {
      note(ep, o, 'refused:unsafe-floor')
      return true
    }
    // h0lo.73: remember what a dig removes (not own ledgered scaffold) so arrival refills it.
    const was = o.op === 'dig' ? bot.blockAt(new Vec3(o.x, o.y, o.z))?.name : null
    const own = was && Array.isArray(ctx.litter) && ctx.litter.some((e) => key(e) === key(o) && e.name === was)
    ep.pending = true; ep.waitAt = now
    esc.primitive(bot, ctx, ep, o, NOOP).then((r) => r, (err) => (err && err.message === 'build-preempted' ? 'preempted' : 'error')).then((r) => {
      if (ep.cancelled) return
      ep.pending = false
      if (r !== 'walking') note(ep, o, r)
      if (r === 'dug' || r === 'placed') ep.edited = true
      if (r === 'dug' && !own) ep.dug.push({ x: o.x, y: o.y, z: o.z, name: was })
    })
    return true
  }
  // A plan that changed the terrain gets one more editing walk on the changed route.
  if (ep.edited && !ep.retried) {
    ep.retried = true
    ep.rungs = rungsFor(bot, ep).slice(0, 1)
    return true
  }
  if (ep.calls >= MAX_CALLS || !modelEnabled(ctx)) {
    if (ep.arrived && bot.entity.onGround && key(feet) !== key(ep.modelStart)) { ep.done = 'repositioned'; return restore(bot, ctx, s, ep, now) }
    return giveUp(bot, ctx, s, ep, 'unreachable')
  }
  const ask = (ctx.brain && ctx.brain.escalate) || ((obs) => esc.llmEscalate(obs, SYSTEM))
  const obs = observe(bot, ctx, ep)
  ep.plan = null
  ep.pending = true; ep.waitAt = now
  Promise.resolve().then(() => {
    if (!live(bot, ctx, ep)) return null
    ep.local.sent = true
    ep.calls++
    return ask(obs)
  }).then((ans) => {
    if (!live(bot, ctx, ep)) return
    ep.pending = false
    ep.queue = esc.parsePlan(ans)
    ep.plan = `[${ep.queue.map(esc.primText).join(' ')}]`
    if (!ep.queue.length) giveUp(bot, ctx, s, ep, 'empty-plan')
  }, () => { if (live(bot, ctx, ep)) giveUp(bot, ctx, s, ep, 'planner-unavailable') })
  return true
}

module.exports = { tick, localTrial, noteUnreachable, suspend, quarryBusy, MAX_CALLS, NOPATH_TICKS, COOLDOWN_MS }
