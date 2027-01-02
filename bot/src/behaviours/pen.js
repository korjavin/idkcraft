'use strict'

// pen (idkcraft-qphv.3): bring animals into the built farm's pen by holding
// their food, shut the gate, count them. Called from farmbuild's built tick
// like cropTick. State on ctx.farmBuild.pen (in memory only).
//
// Episode: pick the nearest lurable animal outside the pen (food for it in
// the pack), approach it with the food held, walk to the interior cell
// farthest from the gate pacing for it (wait when it lags, walk back to it,
// drop it after 3 returns), then put the food away, step out past the gate
// and shut it. Every wait is bounded; the step only ever ends done.
// v2: no entity metadata over the bridge — name, position, isValid only.

const Vec3 = require('vec3')
const { foods, breedingFoods, chooseMeal } = require('../animal-food')
const { goals } = require('mineflayer-pathfinder')
const { PEN, GATE, PLAN, penX, sidewaysGate, inPen: inside } = require('../farm-plan')
const { stepDone, chatStep, resetIdleRun } = require('../step')
const { doorOpen, clearGoal } = require('./util')
const doors = require('../doors')
const { STRUCK_TTL_MS, feedSettled } = require('./farm')

const LURE_RADIUS = 48
const PEN_LURE_TARGET = 4
const LURE_NEAR = 6 // approach range
const LURE_KEEP = 6 // the target lags past this: wait, then walk back
const LURE_WAIT_MS = 10000
const LURE_RETURNS = 3
const LURE_ENTER_MS = 20000
const LURE_MAX_MS = 180000
const SHUT_TRIES = 3
const SHUT_RETRY_MS = 5 * 60 * 1000
const CENSUS_LOG_MS = 10 * 60 * 1000
const CHEST_RETRY_MS = 10 * 60 * 1000

const WHEAT = ['wheat']
const FOODS = {
  cow: WHEAT, mooshroom: WHEAT, sheep: WHEAT, goat: WHEAT,
  pig: ['carrot', 'potato', 'beetroot'],
  chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'torchflower_seeds'],
  rabbit: ['carrot', 'dandelion'],
}
const ALL_FOODS = [...new Set(Object.values(FOODS).flat())]
const isFood = (n) => ALL_FOODS.includes(n) || /_seeds$/.test(n)

const items = (bot) => { try { return bot.inventory.items() || [] } catch (_) { return [] } }
// The pack item that feeds this species, or null.
function foodFor(bot, name) {
  const f = FOODS[name]
  if (!f) return null
  return items(bot).find((i) => i && i.count > 0 && (f.includes(i.name) || (name === 'chicken' && /_seeds$/.test(i.name)))) || null
}

const at = (fb, dx, dz) => new Vec3(fb.site.x + penX(fb, dx), fb.site.y, fb.site.z + dz)
const gatePos = (fb) => at(fb, GATE.dx, GATE.dz)
// two out from the gate (z0 side): arrival within OUT_RANGE leaves the body clear of the doorway
const outsidePos = (fb) => at(fb, GATE.dx, GATE.dz - 2)
const OUT_RANGE = 0.8
// The second cell outside may be raised terrain. Once the whole body
// clears the panel on the first cell, close before a sheep follows.
function clearOutside(bot, fb) {
  const pos = bot.entity?.position
  const g = gatePos(fb)
  return process.env.BOT_BODY === 'baritone' && pos && Math.floor(pos.x) === g.x &&
    Math.floor(pos.y) === g.y && Math.floor(pos.z) === g.z - 1 && pos.z <= g.z - 0.4
}
const standPos = (fb) => at(fb, GATE.dx, PEN.z1 - 1) // interior cell farthest from the gate
const gateKey = (fb) => { const g = gatePos(fb); return `${g.x},${g.y},${g.z}` }
const blockAt = (bot, p) => { try { return bot.blockAt(p) } catch (_) { return null } }

// Table animals in the pen interior, or null while a pen corner is unread
// (an unloaded pen never reads as empty, h0lo.57).
function census(bot, fb) {
  if (!fb || !fb.site) return null
  // Pasture blocks stay loaded beyond animal tracking range. The rotating
  // pasture visit brings a worker within the same 32 blocks as upkeepLine.
  if (fb.pasture) {
    const me = bot.entity?.position
    if (!me || Math.hypot(me.x - fb.site.x - 4, me.z - fb.site.z - 4) > 32) return null
  }
  for (const [x, z] of [[PEN.x0, PEN.z0], [PEN.x1, PEN.z0], [PEN.x0, PEN.z1], [PEN.x1, PEN.z1]]) {
    if (!blockAt(bot, at(fb, x, z))) return null
  }
  const out = { in: 0, by: {} }
  for (const e of Object.values(bot.entities || {})) {
    if (!e || e.isValid === false || !inside(fb, e.position)) continue
    if (!FOODS[e.name] && !(process.env.BOT_BODY === 'baritone' && foods(e).length)) continue
    out.in++
    out.by[e.name] = (out.by[e.name] | 0) + 1
  }
  return out
}

// Nearest lurable animal outside the pen within LURE_RADIUS of the gate. Pure.
function pick(bot, fb, now) {
  const p = fb.pen
  const g = gatePos(fb)
  let best = null
  let bestD = Infinity
  for (const e of Object.values(bot.entities || {})) {
    if (!e || !e.position || e.isValid === false || !FOODS[e.name] || inside(fb, e.position)) continue
    if (p && p.struck && p.struck[e.id] > now) continue
    if (process.env.BOT_BODY === 'baritone' && e.name === 'sheep') continue
    const d = Math.hypot(e.position.x - g.x - 0.5, e.position.z - g.z - 0.5)
    if (d > LURE_RADIUS || d >= bestD) continue
    const food = foodFor(bot, e.name)
    if (!food) continue
    best = { e, food: food.name }
    bestD = d
  }
  return best
}

const gateOpen = (bot, fb) => { const b = blockAt(bot, gatePos(fb)); return !!(b && doors.isHandGate(b.name) && doorOpen(b)) }

// Pure read for farmbuild.feasible: no writes (the menu must not flicker).
function ready(bot, fb) {
  if (!fb || !fb.site) return false
  try {
    const p = fb.pen
    if (p && (p.ep || p.shut || p.breed || p.breedShut || p.supply)) return true
    const now = Date.now()
    if (gateOpen(bot, fb) && now >= ((p && p.shutRetryAt) || 0)) return true
    const c = census(bot, fb)
    if (!c || !enclosed(bot, fb) || (fb.pasture && peerAtPen(bot, fb))) return false
    return !!flockPlan(bot, fb, c, now) || (c.in < PEN_LURE_TARGET && (!!pick(bot, fb, now) || (countOf(bot, 'lead') > 0 && !!leadPick(bot, fb, now)))) ||
      !!breedPick(bot, fb, c, now)
  } catch (_) { return false }
}

function censusLog(bot, fb, p, now) {
  const c = census(bot, fb)
  if (!c) return c
  const line = `pen census in=${c.in}${Object.entries(c.by).map(([k, v]) => ` ${k}=${v}`).join('')}`
  if (line !== p.censusLine || now - (p.censusAt || 0) >= CENSUS_LOG_MS) {
    p.censusLine = line
    p.censusAt = now
    console.log(line)
  }
  return c
}

function hold(bot, name) {
  if (bot.heldItem && bot.heldItem.name === name) return
  const it = items(bot).find((i) => i && i.name === name)
  if (!it) return
  try { Promise.resolve(bot.equip(it, 'hand')).catch(() => {}) } catch (_) { /* next tick retries */ }
}

// Another item in hand, else an empty hand only with a free slot (unequip on a
// full pack tosses the stack).
function putAway(bot) {
  if (!(bot.heldItem && isFood(bot.heldItem.name))) return
  try {
    const all = items(bot)
    const other = all.find((i) => i && !isFood(i.name))
    if (other) Promise.resolve(bot.equip(other, 'hand')).catch(() => {})
    else if (typeof bot.unequip === 'function' && all.length < 36) Promise.resolve(bot.unequip('hand')).catch(() => {})
  } catch (_) { /* best-effort: a follower walks out with the body at worst */ }
}

// The pen ring stands whole (fence + gate): a built farm may carry gap cells.
const RING = PLAN.filter((c) => c.phase === 'pen')
function enclosed(bot, fb) {
  return RING.every((c) => {
    const b = blockAt(bot, at(fb, c.dx, c.dz))
    return !!b && (c.kind === 'gate' ? doors.isHandGate(b.name) && !sidewaysGate(fb, b) : b.name.endsWith('_fence'))
  })
}

// Farm walk: false in range, true walking, 'stuck' on timeout.
const WALK_MS = 60000 // h0lo.58: crop walk bound
function walk(bot, fb, key, p, range, near = 2) {
  const bp = bot.entity && bot.entity.position
  if (!bp) return true
  if (process.env.BOT_BODY === 'baritone' && fb.site && key.startsWith('pen-') &&
      doors.isHandGate(blockAt(bot, gatePos(fb))?.name || '')) {
    const gate = gatePos(fb)
    const entering = inside(fb, p)
    // Commit to a cell just beyond the panel, even for an animal in a
    // corner. Continue to the original target once across.
    const crossing = Math.floor(bp.x) === gate.x && Math.floor(bp.z) === gate.z
    if (entering !== inside(fb, bp) || (crossing && fb.walkKey === key + '-leave')) {
      key += entering ? '-enter' : '-leave'
      p = gate.offset(0, 0, entering ? 1 : -1)
      range = 0.45
      near = 0
    }
  }
  const distance = Math.hypot(bp.x - (p.x + 0.5), bp.y - p.y, bp.z - (p.z + 0.5))
  if (distance <= range) { fb.walkKey = null; return false }
  const now = Date.now()
  const expired = now - fb.walkStart >= 3 * WALK_MS
  // A preemption can exhaust the minute or total field timer before
  // the first tick back. Allow one restart, never for a continuous walk.
  const remote = key === 'farm-field' || key === 'pasture'
  const interrupted = now - fb.walkLastTick
  const resume = remote && fb.walkKey === key && !fb.walkRestarted &&
    (interrupted > WALK_MS || (interrupted >= 15000 && now - fb.walkSince > WALK_MS)) && fb.walkGoal && bot.pathfinder?.goal !== fb.walkGoal &&
    (expired || bot.pathfinder?.goal !== undefined) // null is a stopped bridge goal
  fb.walkLastTick = now
  if (fb.walkKey !== key || resume) {
    fb.walkRestarted = !!resume
    fb.walkKey = key
    fb.walkSince = now
    fb.walkStart = now
    fb.walkDistance = distance
    fb.walkGoal = null
  } else if (expired || now - (fb.walkSince || 0) > WALK_MS) {
    // The shared field or pen gate can be 300 blocks away. Grant another minute only
    // after a full chunk of net progress, even if a flee replaced the goal.
    const progressing = (remote || key === 'pen-gate') && distance <= fb.walkDistance - 16
    if (expired || !progressing) {
      fb.walkKey = null
      return 'stuck'
    }
    fb.walkDistance = distance
    fb.walkSince = now
  }
  // A flee reflex can replace the goal while the farm leg is suspended.
  if (!fb.walkGoal || bot.pathfinder?.goal !== fb.walkGoal) {
    try {
      const goal = new goals.GoalNear(p.x, p.y, p.z, near)
      goal.penWalk = true
      bot.pathfinder.setGoal(goal)
      fb.walkGoal = goal
    } catch (_) { /* next tick retries */ }
  }
  return true
}

// Shut a farm gate (the pen's by default; qphv.4 passes the field gate): only
// while the pathfinder is idle, re-read each try, SHUT_TRIES spaced by the
// doors toggle cooldown, never a held gate. State p.shut/p.shutRetryAt. True while it works.
const penGate = (fb) => ({ pos: gatePos(fb), out: outsidePos(fb), name: 'pen' })
function shutStep(bot, ctx, fb, p, now, gate = penGate(fb)) {
  const s = p.shut
  const g = gate.pos
  const key = `${g.x},${g.y},${g.z}`
  const b = blockAt(bot, g)
  if (!b || !doors.isHandGate(b.name) || !doorOpen(b) || doors.held(key)) {
    if (s.tries) console.log(`${gate.name} gate shut`)
    p.shut = null
    return false
  }
  if (s.tries >= SHUT_TRIES) {
    if (now - s.at < doors.DOOR_TOGGLE_COOLDOWN_MS) return true // the last click's echo
    console.log(`${gate.name} gate shut failed tries=${s.tries}`)
    p.shut = null
    p.shutRetryAt = now + SHUT_RETRY_MS // the crop cycle goes on; the doors closer may still shut it
    return false
  }
  const me = bot.entity && bot.entity.position
  const hd = me ? Math.hypot(g.x + 0.5 - me.x, g.z + 0.5 - me.z) : 0
  // out of reach, or in the doorway (never shut the gate into the body)
  if (me && ((hd <= doors.DOOR_CLOSE_DIST && !(gate.name === 'pen' && clearOutside(bot, fb))) || Math.hypot(g.x + 0.5 - me.x, g.y + 0.5 - me.y, g.z + 0.5 - me.z) > doors.DOOR_REACH)) {
    const w = walk(bot, fb, `${gate.name}-gate`, gate.out, OUT_RANGE, 0)
    if (w === true) return true
    if (w === 'stuck') {
      console.log(`${gate.name} gate shut failed tries=${s.tries} why=no-path`)
      p.shut = null
      p.shutRetryAt = now + SHUT_RETRY_MS
      return false
    }
  }
  fb.walkKey = null
  let moving = false
  try { moving = bot.pathfinder.isMoving() } catch (_) { /* idle */ }
  if (moving) { clearGoal(bot, ctx); return true }
  if (s.at && now - s.at < doors.DOOR_TOGGLE_COOLDOWN_MS) return true
  // the doors closer shares this stamp: the two never double-click the gate
  if (!doors.stampReady(ctx, 'doorShutAt', key, now)) return true
  s.tries++
  s.at = now
  try { Promise.resolve(bot.activateBlock(b)).catch(() => {}) } catch (_) { /* counted as a try */ }
  return true
}

function finish(bot, ctx, fb, p, why) {
  const ep = p.ep
  if (why) {
    console.log(`pen lure drop species=${ep.name} why=${why}`)
    if (!p.struck) p.struck = {}
    p.struck[ep.id] = Date.now() + STRUCK_TTL_MS
  }
  ep.phase = 'exit'
}

function episode(bot, ctx, fb, p, now) {
  const ep = p.ep
  // Renew only while actively leading. A night retreat must not leave the gate held.
  const pastureSheep = fb.pasture && ep.name === 'sheep'
  const wheatLure = pastureSheep && !ep.lead && process.env.BOT_BODY === 'baritone'
  if (wheatLure && (!ep.aligned || ep.waitAt)) doors.releaseGate(gateKey(fb))
  else if (ep.phase !== 'exit') doors.holdGate(gateKey(fb), 3000)
  if (ep.phase === 'exit') {
    doors.releaseGate(gateKey(fb))
    putAway(bot)
    // Let the hand swap reach the server before crossing back with followers.
    if (ep.settleAt && now - ep.settleAt < (isFood(bot.heldItem?.name) ? 5000 : 2000)) return true
    const w = !clearOutside(bot, fb) && walk(bot, fb, 'pen-exit', outsidePos(fb), OUT_RANGE, 0)
    if (w === true && now - ep.start <= LURE_MAX_MS + 60000) return true
    // out, or no path out (shutting from inside is fine), or past the cap
    fb.walkKey = null
    clearGoal(bot, ctx)
    p.ep = null
    p.shut = { tries: 0, at: 0 }
    p.done = ep
    return true
  }
  if (ep.lead) return leadStep(bot, ctx, fb, p, now)
  const t = bot.entities && bot.entities[ep.id]
  if (!t || t.isValid === false || !t.position) { finish(bot, ctx, fb, p, 'lost'); return true }
  if (now - ep.start > LURE_MAX_MS) { finish(bot, ctx, fb, p, 'timeout'); return true }
  if (!items(bot).some((i) => i && i.name === ep.food && i.count > 0)) { finish(bot, ctx, fb, p, 'no-food'); return true }
  hold(bot, ep.food) // Baritone swaps the hotbar when it digs or places
  const me = bot.entity.position
  const far = me.distanceTo(t.position)
  if (ep.phase === 'approach') {
    const w = walk(bot, fb, `pen-approach-${ep.id}-${ep.returns}`, t.position.floored(), wheatLure && ep.returns ? 2 : LURE_NEAR)
    if (w === 'stuck') { finish(bot, ctx, fb, p, 'no-path'); return true }
    if (w) return true
    ep.phase = 'lead'
    ep.leadAt = ep.leadAt || now
  }
  const stand = standPos(fb)
  const onStand = Math.hypot(stand.x + 0.5 - me.x, stand.z + 0.5 - me.z) <= 2
  const entered = inside(fb, t.position)
  // A distant approach can exhaust the entry timer before the gate.
  // Draw sheep away from the opening before turning around.
  if (!entered) ep.enteredAt = null
  if (entered && (pastureSheep
    ? (onStand && t.position.z >= gatePos(fb).z + 3) || now - (ep.enteredAt ||= now) > LURE_ENTER_MS
    : onStand || now - ep.leadAt > LURE_ENTER_MS)) {
    if (pastureSheep) {
      clearGoal(bot, ctx)
      putAway(bot)
      doors.releaseGate(gateKey(fb))
      ep.settleAt = now
    }
    console.log(`pen lure in species=${ep.name}`)
    ep.phase = 'exit'
    return true
  }
  function retryApproach() {
    if (wheatLure) doors.releaseGate(gateKey(fb))
    if (++ep.returns >= LURE_RETURNS) { finish(bot, ctx, fb, p, 'slow'); return true }
    ep.phase = 'approach'
    ep.aligned = false
    ep.alignAt = null
    return true
  }
  if (far > LURE_KEEP && !inside(fb, t.position)) {
    if (!ep.waitAt) { ep.waitAt = now; fb.walkKey = null; clearGoal(bot, ctx); return true }
    if (now - ep.waitAt < LURE_WAIT_MS) return true
    ep.waitAt = null
    return retryApproach()
  }
  ep.waitAt = null
  // The sheep follows wheat in a straight line. Bring it to the mouth
  // of the gate before crossing so it doesn't run into the side fence.
  if (ep.name === 'sheep' && process.env.BOT_BODY === 'baritone' && !ep.aligned && !inside(fb, t.position)) {
    const out = outsidePos(fb), raised = out.offset(0, 1, 0)
    const w = walk(bot, fb, 'pen-line-up', require('../farm-plan').standable(bot, raised) ? raised : out, OUT_RANGE, 0)
    if (w === true) return true
    if (!w && far > 3 && now - (ep.alignAt ||= now) < LURE_WAIT_MS) return true
    // Never cross with wheat while the next sheep is still outside lure range.
    if (wheatLure && (w === 'stuck' || far > 3)) return retryApproach()
    ep.aligned = true
    if (wheatLure) doors.holdGate(gateKey(fb), 3000)
  }
  if (walk(bot, fb, 'pen-lead', stand, 1, 0) === 'stuck') finish(bot, ctx, fb, p, 'no-path')
  return true
}

// --- breeding (qphv.9): feed two animals of one species in the pen, over the
// fence first (no gate opens), inside as fallback. Truth = the food count
// after the use (farm.feedSettled); v2 sees no babies or love mode.
const PEN_CAP = 12
const BREAD_KEEP = 4 // farmbuild cropTick's bread target, owned here (no require cycle)
const BREED_COOLDOWN_MS = 6 * 60 * 1000
const BREED_WAIT_MS = 20000
const BREED_MAX_MS = 180000
const BREED_REACH = 3 // over the fence: interior cell next to the ring to the cell outside it
const FEED_REACH = 2.5
const { FEED_SETTLE_MS } = require('./farm')
const countOf = (bot, name) => items(bot).reduce((s, i) => s + (i && i.name === name ? i.count : 0), 0)

// A species to breed now, or null. Pure (ready() uses it).
function breedPick(bot, fb, c, now) {
  if (!c || c.in >= PEN_CAP) return null
  const at = (fb.pen && fb.pen.breedAt) || {}
  if (process.env.BOT_BODY === 'baritone') {
    // Managed sheep use the dedicated flock batch and its own cap.
    const animals = Object.values(bot.entities || {}).filter(e => e && e.name !== 'sheep' &&
      inside(fb, e.position) && !(at[e.name] > now))
    const meal = chooseMeal(bot, animals, { keepWheat: countOf(bot, 'bread') < BREAD_KEEP })
    if (!meal) return null
    return { name: meal.name, food: meal.food[0], meal }
  }
  for (const [name, n] of Object.entries(c.by)) {
    if (n < 2 || now < (at[name] || 0)) continue
    // a food variant with two in the pack; cropTick's bread comes first for wheat (no new reserve system)
    const food = [...new Set(items(bot).map((i) => i && i.name))].find((f) => f && countOf(bot, f) >= 2 &&
      (FOODS[name].includes(f) || (name === 'chicken' && /_seeds$/.test(f))) &&
      !(f === 'wheat' && countOf(bot, 'bread') < BREAD_KEEP))
    if (food) return { name, food }
  }
  // One pig can still be fed, and a pair can take different vegetables.
  if (c.by.pig && !(at.pig > now)) {
    const food = foodFor(bot, 'pig')
    if (food) return { name: 'pig', food: food.name }
  }
  return null
}

// Feed the adult flock first. Keep nearest-first handling for shearing.
function breedTargets(bot, fb, b) {
  const me = bot.entity.position
  return Object.values(bot.entities || {})
    .filter((e) => e && e.isValid !== false && e.name === b.name && inside(fb, e.position) && !b.fed.includes(e.id) && !b.struck.includes(e.id))
    .sort((x, y) => (b.limit && !b.shear && Number(!!x.baby) - Number(!!y.baby)) || me.distanceTo(x.position) - me.distanceTo(y.position))
}

// The standable cell just outside the ring nearest to pos.
function fenceStand(bot, fb, pos) {
  const fpl = require('../farm-plan')
  let best = null
  let bestD = Infinity
  for (const c of RING) {
    if (c.kind === 'gate') continue
    const dx = c.dx + (c.dx === PEN.x0 ? -1 : c.dx === PEN.x1 ? 1 : 0)
    const dz = c.dz + (c.dz === PEN.z0 ? -1 : c.dz === PEN.z1 ? 1 : 0)
    const s = at(fb, dx, dz)
    const d = Math.hypot(s.x + 0.5 - pos.x, s.z + 0.5 - pos.z)
    if (d < bestD && fpl.standable(bot, s)) { best = s; bestD = d }
  }
  return best
}

function breedEnd(bot, ctx, fb, p, why) {
  const b = p.breed
  if (b.shear) {
    if (!b.collectOnly) p.shearAt = Date.now() + 180000
    console.log(`pen shear attempted=${b.fed.length} wool=${Math.max(0, woolCount(bot) - b.before)} why=${why || 'complete'}`)
    fb.walkKey = null
    clearGoal(bot, ctx)
    b.phase = 'exit'
    return true
  }
  if (!p.breedAt) p.breedAt = {}
  p.breedAt[b.name] = Date.now() + BREED_COOLDOWN_MS
  if (b.fed.length) {
    const c = census(bot, fb)
    console.log(`pen breed species=${b.name} fed=${b.fed.length} in=${c ? c.in : '?'} via=${b.via}`)
    // chat only a real pair fed, once per species per hour (verifier: chat noise)
    if (!p.breedChatAt) p.breedChatAt = {}
    if (b.fed.length >= 2 && Date.now() >= (p.breedChatAt[b.name] || 0)) {
      p.breedChatAt[b.name] = Date.now() + 60 * 60 * 1000
      chatStep(bot, ctx, `on my own: fed the ${b.name}s`)
    }
  } else console.log(`pen breed skip species=${b.name} why=${why}`)
  fb.walkKey = null
  clearGoal(bot, ctx)
  if (b.via === 'inside') { b.phase = 'exit'; return true }
  p.breed = null
  stepDone(ctx)
  return true
}

function breedStep(bot, ctx, fb, p, now) {
  const b = p.breed
  if (b.phase === 'exit') {
    putAway(bot)
    const w = !clearOutside(bot, fb) && walk(bot, fb, 'pen-breed-exit', outsidePos(fb), OUT_RANGE, 0)
    if (w === true && now - b.start <= BREED_MAX_MS + 60000) return true
    fb.walkKey = null
    clearGoal(bot, ctx)
    doors.releaseGate(gateKey(fb))
    p.breed = null
    p.shut = { tries: 0, at: 0 }
    p.breedShut = true // step done once the gate reads shut
    return true
  }
  // Only an animal following us through needs a hold. Close from inside
  // before spending a whole shearing/feeding round with the flock.
  if (b.via === 'inside' && inside(fb, bot.entity?.position) && gateOpen(bot, fb)) {
    b.shut ||= { tries: 0, at: 0 }
    const gate = { ...penGate(fb), out: gatePos(fb).offset(0, 0, 2) }
    if (shutStep(bot, ctx, fb, b, now, gate)) return true
    if (gateOpen(bot, fb)) return breedEnd(bot, ctx, fb, p, 'gate-open')
  }
  b.shut = null
  if (b.shear) return shearStep(bot, ctx, fb, p, now)
  if (b.pending) {
    const r = feedSettled(bot, b.pending)
    if (r === 'wait') return true
    const id = b.pending.id
    b.pending = null
    if (r === 'consumed') { b.fed.push(id); b.waitAt = now; resetIdleRun(ctx) } else {
      b.struck.push(id)
      b.misses++
      // a late inventory update must not confirm the next animal: quiet window before the next use
      b.late = { id, count: countOf(bot, b.food), until: now + FEED_SETTLE_MS }
      return true
    }
  }
  if (b.late) {
    const l = b.late
    if (countOf(bot, b.food) < l.count) { // it was eaten after all
      b.late = null
      b.struck = b.struck.filter((x) => x !== l.id)
      b.misses--
      b.fed.push(l.id)
      b.waitAt = now
    } else if (now < l.until) return true
    else b.late = null
  }
  if (b.fed.length >= (b.limit || b.meal?.ids.length || 2) ||
      (b.limit && b.fed.length % 2 === 0 && census(bot, fb)?.in >= FLOCK_CAP)) return breedEnd(bot, ctx, fb, p)
  if (b.meal) b.food = b.meal.food[b.fed.length]
  else if (b.name === 'pig' && !countOf(bot, b.food)) b.food = foodFor(bot, 'pig')?.name
  if (countOf(bot, b.food) < 1) return breedEnd(bot, ctx, fb, p, 'no-food')
  if (now - b.start > BREED_MAX_MS) return breedEnd(bot, ctx, fb, p, 'stuck')
  if (b.via === 'fence' && (b.misses >= 2 || now - b.waitAt > BREED_WAIT_MS)) {
    b.via = 'inside'
    b.misses = 0
    b.struck = [] // fence misses are mostly reach: try those animals once more up close
    fb.walkKey = null
  }
  if (b.via === 'inside' && b.misses >= 2) return breedEnd(bot, ctx, fb, p, 'unconfirmed')
  const t = breedTargets(bot, fb, b).find(e => !b.meal || (e.id === b.meal.ids[b.fed.length] &&
    (b.meal.ids.length === 2 ? breedingFoods(e) : foods(e)).includes(b.food)))
  if (!t) return breedEnd(bot, ctx, fb, p, b.struck.length ? 'unconfirmed' : 'no-animal')
  hold(bot, b.food) // Baritone swaps the hotbar when it digs or places
  const me = bot.entity.position
  if (b.via === 'fence') {
    if (!b.stand) b.stand = fenceStand(bot, fb, t.position)
    if (!b.stand) { b.waitAt = -Infinity; return true } // no cell outside: go inside
    const w = walk(bot, fb, 'pen-breed-fence', b.stand, 1, 0)
    if (w === 'stuck') { b.waitAt = -Infinity; return true } // no way to the fence stand: try the gate
    if (w) { b.waitAt = now; return true }
    if (me.distanceTo(t.position) > BREED_REACH) return true // the animals come to a holder
  } else {
    // range 1, not reach: a reach check alone would pass from the fence stand outside
    const w = inside(fb, me) && me.distanceTo(t.position) <= FEED_REACH ? false : walk(bot, fb, `pen-breed-in-${t.id}-${t.position.floored()}`, t.position.floored(), 1, 1)
    if (w === 'stuck') return breedEnd(bot, ctx, fb, p, 'stuck')
    if (w) return true
  }
  if (!(bot.heldItem && bot.heldItem.name === b.food) || typeof bot.activateEntity !== 'function') return true
  fb.walkKey = null
  clearGoal(bot, ctx) // Baritone stops before the entity use
  const pending = { id: t.id, food: b.food, before: countOf(bot, b.food), at: now, ticks: 0 }
  b.pending = pending
  try {
    Promise.resolve(bot.activateEntity(t)).then(() => { pending.done = true }, () => { pending.done = true; pending.error = true })
  } catch (_) { pending.done = true; pending.error = true }
  return true
}

// Food for a breedable pair from a chest (rate-limited). True while fetching.
function breedFetch(bot, ctx, fb, p, c, now) {
  if (c.in >= PEN_CAP || now < (p.breedChestAt || 0)) return false
  const at = p.breedAt || {}
  let asked = false
  for (const [name, n] of Object.entries(c.by)) {
    if (!FOODS[name] || (name === 'sheep' && process.env.BOT_BODY === 'baritone')) continue
    if (n < 2 || now < (at[name] || 0)) continue
    asked = true
    // Prefer two of the same kind when restocking.
    if (require('./acquire').fromChest(bot, ctx, FOODS[name], 2, { singleVariant: true }) === 'running') return true
  }
  if (asked) p.breedChestAt = now + CHEST_RETRY_MS
  return false
}

// A 7x7 pasture can sustain a working flock alongside the original mixed
// herd. Stop before one wheat holder can draw 24 animals onto one block.
const FLOCK_CAP = 20
const woolCount = bot => items(bot).reduce((n, i) => n + (i.name.endsWith('_wool') ? i.count : 0), 0)

function flockReady(bot, fb) {
  if (process.env.BOT_BODY !== 'baritone' || !fb?.built || !fb.site) return false
  const p = fb.pen
  if (p?.ep?.name === 'sheep' || p?.breed?.name === 'sheep' || p?.breedShut || p?.supply || p?.done?.name === 'sheep') return true
  const c = census(bot, fb)
  return !!(c && enclosed(bot, fb) && flockPlan(bot, fb, c, Date.now()))
}

function peerAtPen(bot, fb) {
  if (process.env.BOT_BODY !== 'baritone') return false
  const roster = require('../fleet-castle').roster()
  const index = roster.indexOf(bot.username)
  const g = gatePos(fb)
  return index > 0 && roster.slice(0, index).some(n => bot.players?.[n]?.entity?.position?.distanceTo(g) <= 16)
}

function flockPlan(bot, fb, c, now) {
  if (process.env.BOT_BODY !== 'baritone' || !fb.built || !bot.entity?.position) return null
  const p = fb.pen || {}
  const g = gatePos(fb)
  if (peerAtPen(bot, fb)) return null
  if (bot.inventory.emptySlotCount?.() !== 0 && woolDrop(bot, fb, now)) return { shear: true, collectOnly: true }
  const sheep = c.by.sheep || 0
  const wheat = countOf(bot, 'wheat')
  if (sheep < 2 && c.in < FLOCK_CAP) {
    const target = Object.values(bot.entities || {}).filter(e => e?.name === 'sheep' && e.isValid !== false &&
      e.position && !inside(fb, e.position) && !(p.struck?.[e.id] > now) && e.position.distanceTo(g) <= LURE_RADIUS)
      .sort((a, b) => a.position.distanceTo(g) - b.position.distanceTo(g))[0]
    if (target && wheat) return { e: target, food: 'wheat' }
    if (target && !(p.wheatAt > now)) return { need: 'wheat', count: 4 }
  }
  if (sheep >= 2 && c.in < FLOCK_CAP && !(p.breedAt?.sheep > now) &&
      (bot.food >= 14 || countOf(bot, 'bread') >= BREAD_KEEP)) {
    const count = 2 * Math.min(Math.floor(sheep / 2), FLOCK_CAP - c.in)
    if (wheat < count && !(p.wheatAt > now)) return { need: 'wheat', count }
    if (wheat >= 2) return { name: 'sheep', food: 'wheat', limit: Math.min(count, 2 * Math.floor(wheat / 2)) }
  }
  if (!sheep || p.shearAt > now || bot.inventory.emptySlotCount?.() === 0) return null
  return countOf(bot, 'shears') ? { shear: true } : { need: 'shears', count: 1 }
}

// Keep the original pen while walking to storage outside animal tracking
// range. Use the existing nearest chest search, never start an iron mine.
function supply(bot, ctx, fb, p, now) {
  const s = p.supply
  const from = (name, count) => require('./acquire').fromChest(bot, ctx, [name], count,
    { construction: true, stockedOnly: name === 'wheat', radius: 128, anchor: gatePos(fb) }) === 'running'
  if (!s.returning && now - s.start < BREED_MAX_MS && countOf(bot, s.need) < s.count) {
    if (from(s.need, s.count)) return true
    if (s.need === 'shears') {
      if (from('iron_ingot', 2)) return true
      if (countOf(bot, 'iron_ingot') >= 2 && require('./craftany')(bot, ctx, 'shears', 1) === 'running') return true
    }
  }
  if (!s.returning && countOf(bot, s.need) < s.count) {
    p[s.need === 'wheat' ? 'wheatAt' : 'shearAt'] = now + CHEST_RETRY_MS
  }
  s.returning = true
  if (now - s.start < BREED_MAX_MS && walk(bot, fb, 'pen-return', outsidePos(fb), 12) === true) return true
  p.supply = null
  return true
}

// The bridge exposes the actual dropped stack but not the sheep's coat.
// Items can land against a fence (in its block). Aim at the closest
// walkable interior cell, never path through the fence to the stack.
function woolDrop(bot, fb, now) {
  const lo = at(fb, PEN.x0, PEN.z0), hi = at(fb, PEN.x1, PEN.z1)
  let best
  for (const e of Object.values(bot.entities || {})) {
    if (!e?.position || e.isValid === false || fb.pen?.woolMiss?.[e.id] > now ||
        !e.getDroppedItem?.()?.name?.endsWith('_wool')) continue
    const p = e.position.floored()
    if (p.x < lo.x || p.x > hi.x || p.z < lo.z || p.z > hi.z || Math.abs(p.y - lo.y) > 1) continue
    const pos = new Vec3(Math.max(lo.x + 1, Math.min(hi.x - 1, p.x)), lo.y, Math.max(lo.z + 1, Math.min(hi.z - 1, p.z)))
    const distance = bot.entity.position.distanceTo(e.position)
    if ((!best || distance < best.distance) && require('../farm-plan').standable(bot, pos)) best = { id: e.id, pos, distance }
  }
  return best
}

// Baritone has no sheared/baby metadata. Use each entity once per round,
// stay by the drop to pick it up, and count only wool actually received.
function shearStep(bot, ctx, fb, p, now) {
  const b = p.breed
  if (now - b.start > BREED_MAX_MS || bot.inventory.emptySlotCount?.() === 0) return breedEnd(bot, ctx, fb, p, 'stop')
  const drop = woolDrop(bot, fb, now)
  if (drop) {
    if (b.pickup?.id !== drop.id) b.pickup = { id: drop.id, until: now + 12000 }
    if (now < b.pickup.until) {
      walk(bot, fb, `pen-wool-${drop.id}-${drop.pos}`, drop.pos, 0.45, 0)
      return true
    }
    p.woolMiss ??= {}
    p.woolMiss[drop.id] = now + 60000
  }
  if (b.pickup) {
    clearGoal(bot, ctx)
    fb.walkKey = null
    b.pickup = null
    if (woolCount(bot) > b.before) resetIdleRun(ctx)
    return true
  }
  if (b.collectOnly) return breedEnd(bot, ctx, fb, p)
  if (b.pending) {
    const a = b.pending
    if (woolCount(bot) <= a.before && now - a.at < 4000) {
      if (a.done && !a.error) walk(bot, fb, 'pen-wool', a.pos, 0.9, 0)
      return true
    }
    if (woolCount(bot) > a.before) resetIdleRun(ctx)
    fb.walkKey = null
    b.pending = null
  }
  if (!countOf(bot, 'shears')) {
    return breedEnd(bot, ctx, fb, p, 'stop')
  }
  const t = breedTargets(bot, fb, b)[0]
  if (!t) return breedEnd(bot, ctx, fb, p)
  hold(bot, 'shears')
  const me = bot.entity.position
  if (!inside(fb, me) || me.distanceTo(t.position) > FEED_REACH) {
    const w = walk(bot, fb, `pen-shear-${t.id}-${t.position.floored()}`, t.position.floored(), 0.9, 0)
    if (w === 'stuck') return breedEnd(bot, ctx, fb, p, 'stuck')
    if (w) return true
  }
  if (bot.heldItem?.name !== 'shears') return true
  clearGoal(bot, ctx)
  b.fed.push(t.id)
  b.pending = { before: woolCount(bot), at: now, pos: t.position.floored() }
  use(bot, t, b.pending)
  return true
}

// --- lead fallback (qphv.10): an animal food cannot bring in (lure-struck, or
// no food for it) walks to the pen on a lead. Same p.ep episode (ep.lead), so
// the exit, gate hold, gate shut and done log are the lure's. v2 cannot read
// the leashed flag: truth is the lead count and the animal's distance.
const LEAD_REACH = 2.5
const LEAD_KEEP = 6 // pacing: wait for the animal past this
const LEAD_SNAP = 12 // a leash snaps past this (Java 26)
const LEAD_TRIES = 2
const LEAD_RECOVER_MS = 20000
const LEAD_NO_MS = 60 * 60 * 1000 // no lead to be had: the crop cycle runs, ask again in an hour

// Nearest table animal outside the pen that food cannot bring in. Pure.
function leadPick(bot, fb, now) {
  const p = fb.pen || {}
  const g = gatePos(fb)
  let best = null
  let bestD = Infinity
  const all = Object.values(bot.entities || {})
  // never take an animal off a player's fence tether (v2 sees no leash flag: a knot nearby is the sign)
  const knots = all.filter((e) => e && e.position && (e.name === 'leash_knot' || e.name === 'lead_knot'))
  for (const e of all) {
    if (!e || !e.position || e.isValid === false || !FOODS[e.name] || inside(fb, e.position)) continue
    if (p.leadStruck && p.leadStruck[e.id] > now) continue
    if (knots.some((k) => k.position.distanceTo(e.position) <= LEAD_SNAP)) continue
    if (!(p.struck && p.struck[e.id] > now) && foodFor(bot, e.name)) continue
    const d = Math.hypot(e.position.x - g.x - 0.5, e.position.z - g.z - 0.5)
    if (d <= LURE_RADIUS && d < bestD) { best = e; bestD = d }
  }
  return best
}

// Start a lead episode, asking acquire for a lead first. True while it holds the body.
function leadTry(bot, ctx, fb, p, now) {
  const t = leadPick(bot, fb, now)
  if (!t) return false
  if (countOf(bot, 'lead') < 1) {
    if (now < (p.leadNoAt || 0)) return false
    const acq = require('./acquire')
    // a ready lead, else its materials, from a known chest; acquire only crafts (slime/string hunts are long and often impossible)
    for (const [names, n] of [[['lead'], 1], [['string'], 4], [['slime_ball'], 1]]) {
      if (acq.fromChest(bot, ctx, names, n) === 'running') return true
    }
    const r = countOf(bot, 'lead') > 0 ? 'done'
      : countOf(bot, 'string') >= 4 && countOf(bot, 'slime_ball') >= 1 ? acq.acquire(bot, ctx, 'lead', 1) : 'failed:no-materials'
    if (r === 'running') return true
    if (r !== 'done') {
      p.leadNoAt = now + LEAD_NO_MS
      console.log(`pen lead skip species=${t.name} why=${r}`)
      return false
    }
  }
  p.ep = { id: t.id, name: t.name, lead: true, start: now, phase: 'approach', tries: 0, leads0: countOf(bot, 'lead'), pending: null, pos: t.position }
  console.log(`pen lead start species=${t.name}`)
  return episode(bot, ctx, fb, p, now)
}

function use(bot, t, pending) {
  try {
    Promise.resolve(bot.activateEntity(t)).then(() => { if (pending) pending.done = true }, () => { if (pending) pending.done = true })
  } catch (_) { if (pending) pending.done = true }
}

// Drop the animal: release it if attached and near, then recover the lead (or exit).
function leadDrop(bot, ctx, fb, ep, why, t, now) {
  console.log(`pen lead drop species=${ep.name} why=${why}`)
  const p = fb.pen
  if (!p.leadStruck) p.leadStruck = {}
  p.leadStruck[ep.id] = now + STRUCK_TTL_MS
  fb.walkKey = null
  clearGoal(bot, ctx)
  if (!ep.attached) { ep.phase = 'exit'; return true }
  if (t && why !== 'snapped') use(bot, t, null)
  leadRecover(bot, ctx, ep, (t && t.position) || ep.pos, now)
  return true
}

function leadRecover(bot, ctx, ep, pos, now) {
  ep.phase = 'recover'
  ep.recoverAt = now
  // the lead lands as an item at the animal: the loot reflex walks onto it
  if (pos) require('../loot').noteDig(bot, ctx, pos.floored ? pos.floored() : pos)
}

function leadStep(bot, ctx, fb, p, now) {
  const ep = p.ep
  const leads = countOf(bot, 'lead')
  if (ep.phase === 'recover') {
    if (leads < ep.leads0 && now - ep.recoverAt <= LEAD_RECOVER_MS) return true
    if (leads < ep.leads0) { // the release may not have landed either: no success chat
      console.log(`pen lead lost species=${ep.name}`)
      ep.in = false
    }
    ep.phase = 'exit'
    return true
  }
  if (ep.pending) {
    const r = feedSettled(bot, ep.pending)
    // a miss with the RPC still open is no verdict: wait for it (bounded) before a retry could detach
    if (r === 'wait' || (r === 'miss' && !ep.pending.done && now - ep.pending.at < 2 * FEED_SETTLE_MS)) return true
    ep.pending = null
    if (r === 'consumed') {
      ep.attached = true
      ep.phase = 'walk'
      console.log(`pen lead attach species=${ep.name}`)
    } else if (++ep.tries >= LEAD_TRIES) return leadDrop(bot, ctx, fb, ep, 'unconfirmed', null, now)
    return true
  }
  const t = bot.entities && bot.entities[ep.id]
  if (!t || t.isValid === false || !t.position) return leadDrop(bot, ctx, fb, ep, ep.attached ? 'snapped' : 'lost', null, now)
  ep.pos = t.position
  if (now - ep.start > LURE_MAX_MS) return leadDrop(bot, ctx, fb, ep, 'timeout', t, now)
  const me = bot.entity.position
  const far = me.distanceTo(t.position)
  if (ep.phase === 'approach') {
    if (ep.tries && leads < ep.leads0) { // a late attach: the count dropped after the miss
      ep.attached = true
      ep.phase = 'walk'
      console.log(`pen lead attach species=${ep.name}`)
      return true
    }
    if (leads < 1) { ep.phase = 'exit'; return true }
    const w = far <= LEAD_REACH ? false : walk(bot, fb, `pen-lead-approach-${ep.id}-${t.position.floored()}`, t.position.floored(), LEAD_REACH, 1)
    if (w === 'stuck') return leadDrop(bot, ctx, fb, ep, 'no-path', t, now)
    if (w) return true
    fb.walkKey = null
    clearGoal(bot, ctx) // Baritone stops before the entity use
    hold(bot, 'lead')
    if (!(bot.heldItem && bot.heldItem.name === 'lead') || typeof bot.activateEntity !== 'function') return true
    ep.pending = { id: t.id, food: 'lead', before: leads, at: now, ticks: 0 }
    use(bot, t, ep.pending)
    return true
  }
  // walk: paced, a leashed animal is pulled after the body
  if (far > LEAD_SNAP) return leadDrop(bot, ctx, fb, ep, 'snapped', null, now)
  const stand = standPos(fb)
  const onStand = Math.hypot(stand.x + 0.5 - me.x, stand.z + 0.5 - me.z) <= 2
  if (onStand && inside(fb, t.position) && far <= LEAD_REACH + 1) {
    fb.walkKey = null
    clearGoal(bot, ctx)
    use(bot, t, null) // a use on the held animal releases it; the lead drops
    ep.in = true
    leadRecover(bot, ctx, ep, t.position, now)
    return true
  }
  if (far > LEAD_KEEP) { fb.walkKey = null; clearGoal(bot, ctx); return true }
  if (walk(bot, fb, 'pen-lead-walk', stand, 1, 0) === 'stuck') return leadDrop(bot, ctx, fb, ep, 'no-path', t, now)
  return true
}

// One pen tick. True while pen work holds the body (the crop cycle waits).
function tick(bot, ctx, fb) {
  if (!fb || !fb.site) return false
  if (ctx.farm?.replantUntil > Date.now() && (ctx.farm.replant || ctx.farm.pendingPlant?.replant || ctx.farm.busy)) return false
  const p = fb.pen || (fb.pen = {})
  const now = Date.now()
  if (p.ep) return episode(bot, ctx, fb, p, now)
  if (p.breed) return breedStep(bot, ctx, fb, p, now)
  // no episode and the gate open (preempted or crashed episode, or ours just ended): shut it first
  if (!p.shut && now >= (p.shutRetryAt || 0) && gateOpen(bot, fb)) p.shut = { tries: 0, at: 0 }
  if (p.shut && shutStep(bot, ctx, fb, p, now)) return true
  if (p.done) {
    const ep = p.done
    p.done = null
    const c = censusLog(bot, fb, p, now)
    // A sheep can follow the shepherd back out during the exit walk.
    // Retry that same nearby animal once, keeping the original deadline.
    const sheep = bot.entities?.[ep.id]
    if (fb.pasture && !ep.lead && ep.name === 'sheep' && ep.settleAt != null && !ep.retriedExit && c?.in === 0 &&
        now - ep.start < LURE_MAX_MS && sheep?.name === 'sheep' && sheep.isValid !== false &&
        sheep.position && !inside(fb, sheep.position) && gatePos(fb).distanceTo(sheep.position) <= 10 &&
        enclosed(bot, fb) && !gateOpen(bot, fb) && !peerAtPen(bot, fb)) {
      p.ep = { id: ep.id, name: ep.name, food: ep.food, start: ep.start, returns: ep.returns, phase: 'approach', retriedExit: true }
      console.log('pen lure retry species=sheep reason=empty-after-exit')
      return true
    }
    console.log(`pen ${ep.lead ? 'lead' : 'lure'} done species=${ep.name} in=${c ? c.in : '?'} ms=${now - ep.start}`)
    if (ep.lead && ep.in && now >= (p.leadChatAt || 0)) {
      p.leadChatAt = now + 60 * 60 * 1000
      chatStep(bot, ctx, `on my own: led a ${ep.name} to the pen`)
    }
    stepDone(ctx)
    return true
  }
  if (p.breedShut) { p.breedShut = false; stepDone(ctx); return true }
  if (p.supply) return supply(bot, ctx, fb, p, now)
  const c = censusLog(bot, fb, p, now)
  if (!c || !enclosed(bot, fb) || (fb.pasture && peerAtPen(bot, fb))) return false
  const task = flockPlan(bot, fb, c, now)
  if (task?.need) {
    p.supply = { ...task, start: now }
    return supply(bot, ctx, fb, p, now)
  }
  if (task?.shear) {
    p.breed = { name: 'sheep', via: 'inside', start: now, fed: [], struck: [], ...task, before: woolCount(bot) }
    return breedStep(bot, ctx, fb, p, now)
  }
  const got = task?.e ? task : !task && c.in < PEN_LURE_TARGET ? pick(bot, fb, now) : null
  if (!got) {
    const bp = task?.limit ? task : breedPick(bot, fb, c, now)
    if (bp) {
      p.breed = { limit: bp.limit, meal: bp.meal, name: bp.name, food: bp.food, start: now, via: 'fence', fed: [], struck: [], misses: 0, waitAt: now, stand: null, pending: null }
      console.log(`pen breed start species=${bp.name} food=${bp.food}`)
      return breedStep(bot, ctx, fb, p, now)
    }
    if (breedFetch(bot, ctx, fb, p, c, now)) return true
    if (c.in >= PEN_LURE_TARGET) return false
    // food from a chest when an animal is around; none anywhere: the field grows it
    if (now >= (p.chestAt || 0)) {
      const g = gatePos(fb)
      const want = new Set()
      for (const e of Object.values(bot.entities || {})) {
        if (!e || !e.position || e.isValid === false || !FOODS[e.name] || (p.struck && p.struck[e.id] > now) || inside(fb, e.position)) continue
        if (Math.hypot(e.position.x - g.x, e.position.z - g.z) <= LURE_RADIUS) FOODS[e.name].forEach((f) => want.add(f))
      }
      if (want.size) {
        const r = require('./acquire').fromChest(bot, ctx, [...want], 1)
        if (r === 'running') return true
        p.chestAt = now + CHEST_RETRY_MS
      }
    }
    return leadTry(bot, ctx, fb, p, now)
  }
  const d = Math.round(bot.entity.position.distanceTo(got.e.position))
  p.ep = { id: got.e.id, name: got.e.name, food: got.food, start: now, phase: 'approach', returns: 0, leadAt: 0, waitAt: null }
  console.log(`pen lure start species=${got.e.name} dist=${d}`)
  chatStep(bot, ctx, `on my own: bringing a ${got.e.name} to the pen`)
  return episode(bot, ctx, fb, p, now)
}

module.exports = { tick, ready, flockReady, walk, census, shutStep, foodFor, FOODS, LURE_RADIUS, PEN_LURE_TARGET, LURE_MAX_MS, LURE_WAIT_MS, PEN_CAP, BREAD_KEEP, BREED_COOLDOWN_MS, BREED_MAX_MS }
