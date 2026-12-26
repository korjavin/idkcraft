'use strict'

// Terrain-scar ledger (idkcraft-mhv0.1), the mirror of litter.js for dug
// cells: ctx.scars [{x,y,z,dim,name,cause,t}] remembers natural ground that
// became air, so a later heal step can refill it. Tracking only, no consumer.
// cause=dig: an own sky-open dig (pits are cut top-down, so every pit cell is
// open when cut; tunnels under a roof are hidden, not scars).
// cause=blast: >= BLAST_N natural cells -> air inside a BLAST_R ball within
// BLAST_MS (creeper, TNT; works on both bodies without a mod event).
// shortcut: own digs are inferred from reach + nearest player (no dig event),
// so a player farther from the cell than the bot (or out of entity range)
// would be ledgered as the bot; add a bridge dig event if that shows up.

const Vec3 = require('vec3')

const MAX = 2000
const LEFT_MS = 30 * 1000
const LEFT_DIST = 5
const RANGE = 64
const REACH = 6
const SKY_SCAN = 64
const BLAST_N = 6
const BLAST_R = 5
const BLAST_MS = 250
const reserved = require('./quarry-reserved')

const key = (p) => `${p.x},${p.y},${p.z}`
const isAir = (b) => !b || /^(air|cave_air|void_air)$/.test(b.name) // water/torches occupy the cell

function natural(name) {
  if (typeof name !== 'string') return false
  return /_ore$/.test(name) || require('./behaviours/flat').isDiggable(name)
}

function skyOpen(bot, pos) {
  for (let y = pos.y + 1; y <= pos.y + SKY_SCAN; y++) {
    const b = bot.blockAt(new Vec3(pos.x, y, pos.z))
    if (!b) return true // past loaded/build height
    if (b.boundingBox !== 'empty') return false
  }
  return true
}

function ownDig(bot, pos) {
  const feet = bot.entity && bot.entity.position
  if (!feet) return false
  const d = (e) => Math.hypot(pos.x + 0.5 - e.x, pos.y + 0.5 - e.y, pos.z + 0.5 - e.z)
  const mine = d(feet)
  if (mine > REACH) return false
  for (const p of Object.values(bot.players || {})) {
    const e = p && p.entity
    if (e && e !== bot.entity && p.username !== bot.username && e.position && d(e.position) < mine) return false
  }
  return true
}

// Cells the bot must never treat as a scar (plans, own scaffold, orders).
function excluded(ctx, pos, name, k) {
  // Dismantled pillars and our temporary access are intentional cuts.
  const job = ctx.deforest
  if (job?.supports?.get(k)?.name === name) return true
  if (job?.target?.kind === 'column' && key(job.target.pos) === k && job.target.name === name) return true
  if (ctx.placedByBot instanceof Set && ctx.placedByBot.has(k)) return true
  if (Array.isArray(ctx.litter) && ctx.litter.some((e) => key(e) === k)) return true
  return require('./litter').planned(ctx, pos, name)
}

function add(ctx, pos, name, dim, cause, now) {
  if (!Array.isArray(ctx.scars)) ctx.scars = []
  const k = key(pos)
  const old = ctx.scars.find((e) => key(e) === k && (!e.dim || !dim || e.dim === dim))
  if (old) {
    if (cause === 'escape') {
      Object.assign(old, { name, cause, t: now })
      return true
    }
    if (old.cause === 'escape' || cause !== 'blast' || old.cause === 'blast') return false
    old.cause = 'blast' // the burst's first cells looked like own digs
    return true
  }
  if (ctx.scars.length >= MAX) ctx.scars.shift()
  ctx.scars.push({ ...pos, dim, name, cause, t: now })
  return true
}

function note(cause, n, pos, quiet) {
  if (!quiet) console.log(`scar add cause=${cause} n=${n} at=${pos.x},${pos.y},${pos.z}`)
  try { require('./metrics').scars.inc({ cause }, n) } catch (_) { /* metrics optional */ }
}

function onBlockUpdate(bot, ctx, oldB, newB, now = Date.now()) {
  const p = (newB && newB.position) || (oldB && oldB.position)
  if (!p) return
  const pos = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  const k = key(pos)
  const dim = (bot.game && bot.game.dimension) || null
  const list = Array.isArray(ctx.scars) ? ctx.scars : []
  if (!isAir(newB) && ctx._scarBurst) ctx._scarBurst = ctx._scarBurst.filter((c) => key(c.pos) !== k)
  const at = list.findIndex((e) => key(e) === k && (!e.dim || !dim || e.dim === dim))
  // A newly cut bank can flood before the swimmer gets out.
  if (at >= 0 && list[at].cause === 'escape' && (isAir(newB) || newB?.name === 'water')) return
  if (at >= 0 && list[at].cause === 'escape' && list[at].name === 'farmland' &&
      ['dirt', 'grass_block'].includes(newB?.name)) return // still needs tilling
  if (at >= 0 &&(!isAir(newB) || require('./litter').planned(ctx, pos, list[at].name))) {
    list.splice(at, 1) // refilled, or a plan now covers it
    return
  }
  if (!oldB || !natural(oldB.name) || !isAir(newB)) return
  if ((ctx.flat && !ctx.flat.parked) || ctx.step === 'tidy' || excluded(ctx, pos, oldB.name, k)) return
  // Burst window: a blast shows up as many cells in a few ticks.
  const burst = (ctx._scarBurst || []).filter((c) => now - c.t <= BLAST_MS)
  burst.push({ pos, name: oldB.name, t: now })
  ctx._scarBurst = burst
  const ball = burst.filter((c) => Math.hypot(c.pos.x - pos.x, c.pos.y - pos.y, c.pos.z - pos.z) <= BLAST_R)
  if (ball.length >= BLAST_N) {
    let n = 0
    for (const c of ball) if (add(ctx, c.pos, c.name, dim, 'blast', c.t)) n++
    if (n) note('blast', n, pos, ball.length > BLAST_N) // one line per blast; its tail cells count silently
    return
  }
  if (ownDig(bot, pos) && skyOpen(bot, pos) && add(ctx, pos, oldB.name, dim, 'dig', now)) note('dig', 1, pos)
}

function install(bot, ctx) {
  if (!bot || bot._scarsInstalled || typeof bot.on !== 'function') return
  bot._scarsInstalled = true
  const fn = (oldB, newB) => {
    try { onBlockUpdate(bot, ctx, oldB, newB) } catch (_) { /* tracking never breaks the world view */ }
  }
  // First in line: trackPlaced/litter drop their own-scaffold keys on the same update.
  if (typeof bot.prependListener === 'function') bot.prependListener('blockUpdate', fn)
  else bot.on('blockUpdate', fn)
}

// Entries a heal step may fill now, nearest first.
function due(bot, ctx, now = Date.now()) {
  const list = Array.isArray(ctx && ctx.scars) ? ctx.scars : []
  const feet = bot && bot.entity && bot.entity.position
  if (!feet || !list.length) return []
  const dim = (bot.game && bot.game.dimension) || null
  const out = []
  for (const e of list) {
    if (e.dim && dim && e.dim !== dim) continue
    const h = Math.hypot(e.x + 0.5 - feet.x, e.z + 0.5 - feet.z)
    if (h > RANGE || Math.abs(e.y - feet.y) > RANGE || reserved(ctx, e)) continue
    if (now - e.t >= LEFT_MS && h >= LEFT_DIST) out.push({ e, h })
  }
  return out.sort((a, b) => a.h - b.h).map((o) => o.e)
}

function entriesOf(v) {
  if (!Array.isArray(v)) return []
  return v.filter((e) => e && [e.x, e.y, e.z, e.t].every(Number.isFinite) && typeof e.name === 'string')
    .slice(-MAX)
    .map((e) => ({ x: e.x, y: e.y, z: e.z, dim: typeof e.dim === 'string' ? e.dim : null, name: e.name, cause: ['blast', 'basin', 'escape'].includes(e.cause) ? e.cause : 'dig', t: e.t }))
}

module.exports = { install, onBlockUpdate, due, add, reserved, entriesOf, natural, MAX, LEFT_MS, LEFT_DIST, RANGE, BLAST_N, BLAST_R, BLAST_MS }
