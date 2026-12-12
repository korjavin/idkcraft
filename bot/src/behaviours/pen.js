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
const { goals } = require('mineflayer-pathfinder')
const { PEN, GATE, PLAN } = require('../farm-plan')
const { stepDone, chatStep } = require('../step')
const { doorOpen, clearGoal } = require('./util')
const doors = require('../doors')
const { STRUCK_TTL_MS } = require('./farm')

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

const at = (fb, dx, dz) => new Vec3(fb.site.x + dx, fb.site.y, fb.site.z + dz)
const gatePos = (fb) => at(fb, GATE.dx, GATE.dz)
// two out from the gate (z0 side): arrival within OUT_RANGE leaves the body clear of the doorway
const outsidePos = (fb) => at(fb, GATE.dx, GATE.dz - 2)
const OUT_RANGE = 0.8
const standPos = (fb) => at(fb, GATE.dx, PEN.z1 - 1) // interior cell farthest from the gate
const gateKey = (fb) => { const g = gatePos(fb); return `${g.x},${g.y},${g.z}` }
const blockAt = (bot, p) => { try { return bot.blockAt(p) } catch (_) { return null } }

function inside(fb, pos) {
  if (!pos) return false
  const dx = Math.floor(pos.x) - fb.site.x, dy = Math.floor(pos.y) - fb.site.y, dz = Math.floor(pos.z) - fb.site.z
  return dx > PEN.x0 && dx < PEN.x1 && dz > PEN.z0 && dz < PEN.z1 && dy >= -1 && dy <= 2
}

// Table animals in the pen interior, or null while a pen corner is unread
// (an unloaded pen never reads as empty, h0lo.57).
function census(bot, fb) {
  if (!fb || !fb.site) return null
  for (const [x, z] of [[PEN.x0, PEN.z0], [PEN.x1, PEN.z0], [PEN.x0, PEN.z1], [PEN.x1, PEN.z1]]) {
    if (!blockAt(bot, at(fb, x, z))) return null
  }
  const out = { in: 0, by: {} }
  for (const e of Object.values(bot.entities || {})) {
    if (!e || e.isValid === false || !FOODS[e.name] || !inside(fb, e.position)) continue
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
    if (p && (p.ep || p.shut)) return true
    const now = Date.now()
    if (gateOpen(bot, fb) && now >= ((p && p.shutRetryAt) || 0)) return true
    const c = census(bot, fb)
    return !!c && c.in < PEN_LURE_TARGET && enclosed(bot, fb) && !!pick(bot, fb, now)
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
    return !!b && (c.kind === 'gate' ? doors.isHandGate(b.name) : b.name.endsWith('_fence'))
  })
}

// Farm walk (moved from farmbuild.js): false in range, true walking, 'stuck' past WALK_MS.
const WALK_MS = 60000 // h0lo.58: crop walk bound
function walk(bot, fb, key, p, range, near = 2) {
  const bp = bot.entity && bot.entity.position
  if (!bp) return true
  if (Math.hypot(bp.x - (p.x + 0.5), bp.y - p.y, bp.z - (p.z + 0.5)) <= range) { fb.walkKey = null; return false }
  if (fb.walkKey !== key) {
    fb.walkKey = key
    fb.walkSince = Date.now()
    try { bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, near)) } catch (_) { /* next tick retries */ }
  } else if (Date.now() - (fb.walkSince || 0) > WALK_MS) {
    // h0lo.58: a walk that ended short of range (goal "reached" off by a step) never idles the step
    fb.walkKey = null
    return 'stuck'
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
  if (me && (hd <= doors.DOOR_CLOSE_DIST || Math.hypot(g.x + 0.5 - me.x, g.y + 0.5 - me.y, g.z + 0.5 - me.z) > doors.DOOR_REACH)) {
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
  if (ep.phase === 'exit') {
    putAway(bot)
    const w = walk(bot, fb, 'pen-exit', outsidePos(fb), OUT_RANGE, 0)
    if (w === true && now - ep.start <= LURE_MAX_MS + 60000) return true
    // out, or no path out (shutting from inside is fine), or past the cap
    fb.walkKey = null
    clearGoal(bot, ctx)
    doors.releaseGate(gateKey(fb))
    p.ep = null
    p.shut = { tries: 0, at: 0 }
    p.done = ep
    return true
  }
  const t = bot.entities && bot.entities[ep.id]
  if (!t || t.isValid === false || !t.position) { finish(bot, ctx, fb, p, 'lost'); return true }
  if (now - ep.start > LURE_MAX_MS) { finish(bot, ctx, fb, p, 'timeout'); return true }
  if (!items(bot).some((i) => i && i.name === ep.food && i.count > 0)) { finish(bot, ctx, fb, p, 'no-food'); return true }
  hold(bot, ep.food) // Baritone swaps the hotbar when it digs or places
  const me = bot.entity.position
  const far = me.distanceTo(t.position)
  if (ep.phase === 'approach') {
    const w = walk(bot, fb, `pen-approach-${ep.id}-${ep.returns}`, t.position.floored(), LURE_NEAR)
    if (w === 'stuck') { finish(bot, ctx, fb, p, 'no-path'); return true }
    if (w) return true
    ep.phase = 'lead'
    ep.leadAt = ep.leadAt || now
  }
  const stand = standPos(fb)
  const onStand = Math.hypot(stand.x + 0.5 - me.x, stand.z + 0.5 - me.z) <= 2
  if (inside(fb, t.position) && (onStand || now - ep.leadAt > LURE_ENTER_MS)) {
    console.log(`pen lure in species=${ep.name}`)
    ep.phase = 'exit'
    return true
  }
  if (far > LURE_KEEP && !inside(fb, t.position)) {
    if (!ep.waitAt) { ep.waitAt = now; fb.walkKey = null; clearGoal(bot, ctx); return true }
    if (now - ep.waitAt < LURE_WAIT_MS) return true
    ep.waitAt = null
    if (++ep.returns >= LURE_RETURNS) { finish(bot, ctx, fb, p, 'slow'); return true }
    ep.phase = 'approach'
    return true
  }
  ep.waitAt = null
  if (walk(bot, fb, 'pen-lead', stand, 1, 0) === 'stuck') finish(bot, ctx, fb, p, 'no-path')
  return true
}

// One pen tick. True while pen work holds the body (the crop cycle waits).
function tick(bot, ctx, fb) {
  if (!fb || !fb.site) return false
  const p = fb.pen || (fb.pen = {})
  const now = Date.now()
  if (p.ep) return episode(bot, ctx, fb, p, now)
  // no episode and the gate open (preempted or crashed episode, or ours just ended): shut it first
  if (!p.shut && now >= (p.shutRetryAt || 0) && gateOpen(bot, fb)) p.shut = { tries: 0, at: 0 }
  if (p.shut && shutStep(bot, ctx, fb, p, now)) return true
  if (p.done) {
    const ep = p.done
    p.done = null
    const c = censusLog(bot, fb, p, now)
    console.log(`pen lure done species=${ep.name} in=${c ? c.in : '?'} ms=${now - ep.start}`)
    stepDone(ctx)
    return true
  }
  const c = censusLog(bot, fb, p, now)
  if (!c || c.in >= PEN_LURE_TARGET || !enclosed(bot, fb)) return false
  const got = pick(bot, fb, now)
  if (!got) {
    // food from a chest when an animal is around; none anywhere: the field grows it
    if (now < (p.chestAt || 0)) return false
    const g = gatePos(fb)
    const want = new Set()
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !e.position || e.isValid === false || !FOODS[e.name] || (p.struck && p.struck[e.id] > now) || inside(fb, e.position)) continue
      if (Math.hypot(e.position.x - g.x, e.position.z - g.z) <= LURE_RADIUS) FOODS[e.name].forEach((f) => want.add(f))
    }
    if (!want.size) return false
    const r = require('./acquire').fromChest(bot, ctx, [...want], 1)
    if (r === 'running') return true
    p.chestAt = now + CHEST_RETRY_MS
    return false
  }
  const d = Math.round(bot.entity.position.distanceTo(got.e.position))
  p.ep = { id: got.e.id, name: got.e.name, food: got.food, start: now, phase: 'approach', returns: 0, leadAt: 0, waitAt: null }
  doors.holdGate(gateKey(fb), LURE_MAX_MS + 60000)
  console.log(`pen lure start species=${got.e.name} dist=${d}`)
  chatStep(bot, ctx, `on my own: bringing a ${got.e.name} to the pen`)
  return episode(bot, ctx, fb, p, now)
}

module.exports = { tick, ready, walk, census, shutStep, foodFor, FOODS, LURE_RADIUS, PEN_LURE_TARGET, LURE_MAX_MS, LURE_WAIT_MS }
