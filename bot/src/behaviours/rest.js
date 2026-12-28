'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const body = require('../body')
const roam = require('./roam')
const { stepGen, stepFailed, stepDone, isFinished } = require('../step')

// Castle anchor (g0z.23): with nobody visible and an open castle, wait at
// its entrance (the gocastle stance) instead of the home site, so a
// blocked build finds the bot nearby when the backoff expires. Deferred
// require (the goal <-> castle cycle precedent).
function castleAnchor(ctx) {
  try {
    const st = ctx && ctx.castle
    if (!st || st.parked || st.phase === 'complete') return null
    if (!st.site || typeof st.site.x !== 'number') return null
    return require('./castle').entrance(st)
  } catch (_) {
    return null
  }
}

const INVENTORY_STALE_MS = 30 * 60 * 1000
const INVENTORY_WALK_MS = 30000

// Keep the existing castle discovery pass. Other sites use scout's
// remembered chests, so resting does not add another world scan.
function castleChests(bot, home) {
  if (!home || home.kind !== 'castle' || !home.site) return []
  try {
    const box = require('../residence').of(home).box(home)
    const ids = require('../blockids').resolveIds(bot, ['chest', 'trapped_chest', 'barrel'])
    if (!ids || ids.length === 0) return []
    const inBox = (p) => p.x >= box.min.x && p.x <= box.max.x && p.y >= box.min.y && p.y <= box.max.y && p.z >= box.min.z && p.z <= box.max.z
    return (bot.findBlocks({ matching: ids, maxDistance: 96, count: 64 }) || []).filter(inBox)
  } catch (_) {
    return []
  }
}

function pickInventoryChest(bot, ctx, bp, refreshRemembered, now) {
  const sp = require('./stockpile')
  const found = castleChests(bot, ctx.home)
  if (found.length > 0) sp.rememberChests(ctx, found)
  const remembered = ctx.chests || []
  const distance = (p) => Math.hypot(bp.x - p.x, bp.y - p.y, bp.z - p.z)
  const nearby = refreshRemembered ? remembered.filter((p) => distance(p) <= sp.NEARBY_CHEST_RADIUS) : []
  // packroom stores a double chest snapshot on the opened lid only.
  const mates = new Set(remembered.filter(c => c.mate && Number.isFinite(c.at) && now - c.at < INVENTORY_STALE_MS)
    .map(c => `${c.mate.x},${c.mate.y},${c.mate.z}`))
  let pick = null
  for (const p of [...found, ...nearby]) {
    // Passive reads must not chain across the map or down into a cave during prep.
    const st = ctx.castle
    if (refreshRemembered && ctx.step === 'rest' && st?.fleetProject && st.phase === 'prep' && !st.parked && st.site &&
        (p.y < st.site.y || !require('../castle').inFootprint(st, p))) continue
    if (mates.has(`${p.x},${p.y},${p.z}`)) continue
    const e = remembered.find((c) => c.x === p.x && c.y === p.y && c.z === p.z)
    if (e && Number.isFinite(e.at) && now - e.at < INVENTORY_STALE_MS) continue
    if (e && Number.isFinite(e.failAt) && now - e.failAt < INVENTORY_STALE_MS) continue
    const d = distance(p)
    if (!pick || d < pick.d) pick = { p, d }
  }
  if (pick) pick.passive = !found.some((p) => p.x === pick.p.x && p.y === pick.p.y && p.z === pick.p.z)
  return pick
}

function cancelInventoryWalk(bot, ctx, failed = false) {
  const walk = ctx && ctx.restPeekWalk
  if (!walk) return
  ctx.restPeekWalk = null
  if (ctx.lastGoalKey === walk.key) {
    if (failed || (!bot.pathfinder.goal && ctx.lastPathStatus === 'noPath')) require('./stockpile').markChestFailed(ctx, walk.p)
    if (!bot.pathfinder.goal || bot.pathfinder.goal === walk.goal) require('./util').clearGoal(bot, ctx)
  }
  body.claimBody(bot, ctx, ctx.body?.owner || 'work')
}

// Optional reads own their timeout. Do not turn a failed or stalled visit
// into the work step's general dig/escape recovery target.
function tickInventoryWalk(bot, ctx, now = Date.now()) {
  const walk = ctx.restPeekWalk
  const goal = bot.pathfinder.goal
  if (!walk || ctx.step !== 'rest' || ctx.lastGoalKey !== walk.key || (goal && goal !== walk.goal)) return false
  if (ctx.stuck || ctx.recovery) {
    cancelInventoryWalk(bot, ctx)
    return false
  }
  const bp = bot.entity?.position
  const { p } = walk
  if (bp && Math.hypot(bp.x - p.x, bp.y - p.y, bp.z - p.z) > require('./packroom').INTERACT_REACH &&
    (!goal || now >= walk.until || ctx.lastPathStatus === 'noPath' || ctx.lastPathStatus === 'timeout')) {
    cancelInventoryWalk(bot, ctx, true)
  }
  return true
}

function chestInventory(bot, ctx, refreshRemembered = false) {
  try {
    if (!ctx || ctx.restPeekInFlight) return !!(ctx && ctx.restPeekInFlight)
    const bp = bot.entity && bot.entity.position
    if (!bp || (refreshRemembered && typeof bot.openChest !== 'function')) return false
    const sp = require('./stockpile')
    const now = Date.now()
    if (ctx.restPeekWalk && ctx.lastGoalKey !== ctx.restPeekWalk.key) cancelInventoryWalk(bot, ctx)
    const walk = refreshRemembered && ctx.restPeekWalk
    const pick = walk || pickInventoryChest(bot, ctx, bp, refreshRemembered, now)
    if (!pick) return false
    const { p } = pick
    const passive = walk || (refreshRemembered && pick.passive)
    const key = `rest-inventory:${p.x},${p.y},${p.z}`
    const packroom = require('./packroom')
    if (Math.hypot(bp.x - p.x, bp.y - p.y, bp.z - p.z) > packroom.INTERACT_REACH) {
      if (passive) {
        if (!walk) {
          const goal = new goals.GoalNear(p.x, p.y, p.z, 2)
          const owner = ctx.body?.owner || 'work'
          body.claimBody(bot, ctx, owner, { walk: true })
          try {
            require('./util').issueGoal(bot, ctx, goal, key, false)
            ctx.restPeekWalk = { p, key, goal, until: now + INVENTORY_WALK_MS }
          } catch (_) {
            sp.markChestFailed(ctx, p)
            return false
          } finally {
            body.claimBody(bot, ctx, owner)
          }
        } else tickInventoryWalk(bot, ctx, now)
        return true
      }
      if (ctx.lastGoalKey === key && !bot.pathfinder.isMoving()) {
        ctx.restPeekStalls = (ctx.restPeekStalls || 0) + 1
        if (ctx.restPeekStalls > 10) { sp.markChestFailed(ctx, p); ctx.restPeekStalls = 0; ctx.lastGoalKey = null }
        return true
      }
      if (ctx.lastGoalKey !== key) { ctx.restPeekStalls = 0; require('./util').issueGoal(bot, ctx, new goals.GoalNear(p.x, p.y, p.z, 2), key, false) }
      return true
    }
    if (passive) cancelInventoryWalk(bot, ctx)
    const gen = stepGen(ctx)
    const goalKey = ctx.lastGoalKey
    const valid = passive ? () => !ctx.paused && ctx.work && stepGen(ctx) === gen && ctx.lastGoalKey === goalKey : null
    ctx.restPeekInFlight = true
    void packroom.withChest(bot, ctx, async () => true, new Vec3(p.x, p.y, p.z), valid).then((r) => {
      ctx.restPeekInFlight = false
      if (valid && !valid()) return
      ctx.lastGoalKey = null
      if (passive && r?.status === 'gone') return // withChest removed the old sighting
      if (!r || r.status !== 'ok') { sp.markChestFailed(ctx, p); return }
      const e = ctx.chests.find((c) => c.x === p.x && c.y === p.y && c.z === p.z)
      const label = passive ? 'rest inventory' : 'castle inventory'
      try { console.log(`${label} chest=${p.x},${p.y},${p.z} items=${Object.keys((e && e.contents) || {}).length}`) } catch (_) { /* log best-effort */ }
    }, () => { ctx.restPeekInFlight = false })
    return true
  } catch (_) {
    return false
  }
}

// rest: stroll around the home site (world spawn until bead .4 sets one).
// Pseudo-target: roam only reads target.position (username/id just tag goal
// keys), and a static point never trips GoalFollow.hasChanged, so the bot
// strolls out and walks back without replanning churn. The position must be
// a real Vec3 — GoalFollow.hasChanged calls position.floored(), which plain
// home-site coords lack (live crash); a Vec3 re-wraps losslessly.
function rest(bot, ctx, target, state) {
  // An order's step-aside walk (llm-orders retry) owns rest while it runs.
  const aside = ctx && ctx.orderAside
  if (aside && Date.now() < aside.until) {
    cancelInventoryWalk(bot, ctx)
    const key = `aside:${Math.round(aside.x)},${Math.round(aside.z)}`
    try {
      if (ctx.lastGoalKey !== key || !bot.pathfinder.isMoving()) {
        require('./util').issueGoal(bot, ctx, new goals.GoalNear(aside.x, aside.y, aside.z, 2), key, false)
      }
    } catch (_) { /* walk best-effort */ }
    return
  }
  // Player near (the ticker hands the nearest visible player as target):
  // stroll near them, never wander back to the site trap while the owner
  // stands next to the bot (p4s). Roam reuses follow at >6 blocks and picks
  // new points past the executor wedge — no new logic here.
  // During prep a visible player can pull a resting worker across the
  // world and bypass the material retry timer. Keep the site anchor.
  const prep = process.env.BOT_BODY === 'baritone' && ctx.work && ctx.step === 'rest' &&
    ctx.castle?.phase === 'prep' && !ctx.castle.parked && ctx.castle.site
  if (target && target.position && !prep) {
    cancelInventoryWalk(bot, ctx)
    ctx.restAnchorWalk = null
    roam(bot, ctx, target, state)
    return
  }
  // Rest remains the fallback, but don't immediately cross the gate again.
  if (Date.now() < ctx.restWalkRetryAt) {
    cancelInventoryWalk(bot, ctx)
    ctx.restAnchorWalk = null
    require('./util').clearGoal(bot, ctx)
    return
  }
  if (chestInventory(bot, ctx, process.env.BOT_BODY === 'baritone' && ctx?.work)) return
  // h0lo.49: an anchor that failed twice is skipped for the next one (castle, home, spawn).
  // During prep a failed entrance walk must not send builders home across the map.
  const entrance = castleAnchor(ctx)
  const anchors = (prep ? [entrance] : [entrance, ctx.home && ctx.home.site, bot && bot.spawnPoint]).filter(Boolean)
  const bad = ctx.restAnchorFail
  const failedTwice = (a) => bad && bad.n >= 2 && a.x === bad.x && a.y === bad.y && a.z === bad.z
  // An alternate failing must not erase the previous anchor's live cooldown.
  const now = Date.now()
  const held = (ctx.restAnchorHolds || []).filter(h => now < h.until)
  const available = anchors.filter(a => !held.some(h => h.x === a.x && h.y === a.y && h.z === a.z))
  const site = available.find(a => !failedTwice(a)) || available[0]
  if (!site && anchors.length) {
    require('./util').clearGoal(bot, ctx)
    return
  }
  if (!site) return
  // h0lo.40: a rest walk that answered noPath (deck above the anchor, prod
  // 415x unreachable + 90 wedges) fails the rest step so the arbiter re-picks
  // (material work by day), and stands at most ANCHOR_HOLD_MS meanwhile.
  // v2 only (v1 body out of scope); the hold binds to the anchor whose walk failed.
  const v2 = process.env.BOT_BODY === 'baritone'
  const sameAnchor = (a) => a && a.x === site.x && a.y === site.y && a.z === site.z
  // A daytime rest while the castle waits on material ends every ANCHOR_HOLD_MS so
  // the arbiter re-reads the menu (the held fetch is re-offered there, goal.js menuNames).
  if (v2 && ctx.step === 'rest' && !isFinished(ctx.stepStatus) && ctx.castleWord?.kind && ctx.castle && !ctx.castle.parked) {
    if (!ctx.restMaterialAt) ctx.restMaterialAt = now
    else if (now - ctx.restMaterialAt >= ANCHOR_HOLD_MS) { ctx.restMaterialAt = 0; stepDone(ctx); return }
  } else ctx.restMaterialAt = 0
  // The large fleet floor is already on site. Walking to the entrance
  // through finished walls can turn a material wait into repeated recovery.
  const feet = bot.entity?.position
  if (prep && ctx.castle.fleetProject && Math.floor(feet?.y) === prep.y &&
      require('../castle').scaleOf(ctx.castle.blueprintVersion) >= 2 &&
      require('../castle').inFootprint(ctx.castle, feet)) {
    if (ctx.restAnchorWalk && /^roam-back:/.test(ctx.lastGoalKey)) require('./util').clearGoal(bot, ctx)
    ctx.restAnchorWalk = null
    return
  }
  // The anchor moved (castle parked -> home): drop a walk aimed at the old one.
  if (v2 && ctx.restAnchorWalk && !sameAnchor(ctx.restAnchorWalk) && /^roam/.test(String(ctx.lastGoalKey || ''))) require('./util').clearGoal(bot, ctx)
  if (v2 && ctx.lastPathStatus === 'noPath' && sameAnchor(ctx.restAnchorWalk) &&
      /^roam-back:/.test(String(ctx.lastGoalKey || ''))) {
    // h0lo.49: a repeat on the same anchor doubles the hold (cap 2 min); from the second
    // fail the next anchor is walked instead, and the menu offers other work meanwhile.
    ctx.lastPathStatus = 'none' // Consume this verdict before a retry or a change of anchor.
    const n = sameAnchor(ctx.restAnchorFail) ? (ctx.restAnchorFail.n || 1) + 1 : 1
    const hold = Math.min(ANCHOR_HOLD_MS * 2 ** (n - 1), 2 * 60 * 1000)
    if (bad && now < bad.until) held.push(bad)
    ctx.restAnchorHolds = held
    ctx.restAnchorFail = { x: site.x, y: site.y, z: site.z, until: now + hold, n }
    console.log(`rest anchor unreachable: re-pick, standing in place <=${hold / 1000}s n=${n}`)
    if (ctx.step === 'rest' && !isFinished(ctx.stepStatus)) stepFailed(ctx, 'unreachable')
  }
  if (v2 && sameAnchor(ctx.restAnchorFail) && now < ctx.restAnchorFail.until) {
    require('./util').clearGoal(bot, ctx) // also drops lastGoalKey, so the noPath above latches once
    return
  }
  const p = site && typeof site.floored === 'function' ? site : new Vec3(site.x, site.y, site.z)
  ctx.restAnchorWalk = { x: site.x, y: site.y, z: site.z }
  const anchorOnly = !!prep && require('../castle').scaleOf(ctx.castle.blueprintVersion) >= 2
  roam(bot, ctx, { position: p, anchorOnly }, state)
}
const ANCHOR_HOLD_MS = 30 * 1000

module.exports = rest
module.exports.castleInventory = chestInventory
module.exports.cancelInventoryWalk = cancelInventoryWalk
module.exports.tickInventoryWalk = tickInventoryWalk
