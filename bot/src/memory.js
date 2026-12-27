'use strict'

// Disk memory (idkcraft-hlk): homes, resource finds, explored chunks,
// danger spots, remembered chests, and the gear ledger survive bot
// restart/redeploy. One JSON file on a named
// volume (/app/memory/<BOT_USERNAME>.json), atomic write (tmp + rename),
// throttled periodic save plus save on setHome and on disconnect. Load runs
// before spawn adoption; a missing, corrupt or other-world file means empty
// memory, never a crash. No decision logic — only the existing stores
// (home shape, resources.js, explore visited, danger.js), serialized.

const fs = require('node:fs')
const path = require('node:path')
const Vec3 = require('vec3')
const resources = require('./resources')
const danger = require('./danger')
const { savedProject } = require('./fun-project-plan')
const fleet = require('./fleet-castle')
const foodRoutes = require('./food-route-memory')
const trees = require('./behaviours/tree-work')
const { fileFor, safeName, worldKey } = require('./memory-location')

const VERSION = 1
const SAVE_MIN_MS = 45000 // periodic tick save at most this often
const VISITED_MAX = 4096 // MAX_RADIUS 512 spiral holds ~3.2k chunks
const HOMES_MAX = 8
const { CHESTS_MAX, trimChests } = require('./chest-memory')

function num(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function pt(p) {
  if (!p) return null
  const x = num(p.x)
  const y = num(p.y)
  const z = num(p.z)
  return x === null || y === null || z === null ? null : { x, y, z }
}

// Revive to Vec3 (revmux 01-review): producers (adoptHome, build) store
// home coords as Vec3 and consumers (craft's blockAt(table)) need the
// methods — a plain {x,y,z} throws inside prismarine-world and craft then
// walks to the table forever instead of crafting.
function v3(p) {
  const q = pt(p)
  return q ? new Vec3(q.x, q.y, q.z) : null
}

// Given-up build cells (idkcraft-ipn.10): blueprint indices, sanitized both
// ways (a hand-edited file must not inject shapes). Cap 256 — the v2 plan
// holds 99; anything longer is garbage, not a plan.
const BUILD_SKIP_MAX = 256
// Verdict stamps for the skip retry (revmux 01 core-4): { idx: epochMs }.
// Same sanitize-and-cap discipline as skipOf — a hand-edited file must not
// inject shapes, and a far-future stamp must not freeze a cell past its
// retry window. Only skips already accepted by skipOf keep their stamps.
function skipAtOf(v, skip) {
  const out = {}
  try {
    if (v && typeof v === 'object' && Array.isArray(skip) && skip.length) {
      const keep = new Set(skip)
      for (const k of Object.keys(v)) {
        const n = Number(k)
        const t = v[k]
        if (!Number.isInteger(n) || n < 0 || n >= BUILD_SKIP_MAX) continue
        if (!keep.has(n)) continue
        if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > Date.now() + 86400000) continue
        out[n] = t
      }
    }
  } catch (_) { /* stamps best-effort */ }
  return out
}
// Remembered chest sightings (idkcraft-0jvh follow-up): integer block
// positions, deduped, capped like every other store (a hand-edited file
// must not inject shapes; floats never occur — rememberChests floors).
function chestSpotsOf(v) {
  const out = []
  try {
    if (Array.isArray(v)) {
      const seen = new Set()
      for (const e of v) {
        if (!e || typeof e !== 'object') continue
        if (!Number.isInteger(e.x) || !Number.isInteger(e.y) || !Number.isInteger(e.z)) continue
        const key = `${e.x},${e.y},${e.z}`
        if (seen.has(key)) continue
        seen.add(key)
        const spot = { x: e.x, y: e.y, z: e.z }
        if (Number.isSafeInteger(e.foodNoPathAt) && e.foodNoPathAt > 0 && e.foodNoPathAt <= Date.now()) spot.foodNoPathAt = e.foodNoPathAt
        // y7lp: last-read snapshot (old x,y,z-only files simply have none)
        if (Number.isFinite(e.at) && e.contents && typeof e.contents === 'object' && !Array.isArray(e.contents)) {
          const contents = {}
          const items = Object.entries(e.contents)
          for (const [n, c] of items) if (Number.isInteger(c) && c > 0) contents[n] = c
          spot.contents = contents
          spot.at = e.at
          const m = e.mate
          if (m && Number.isInteger(m.x) && m.y === e.y && Number.isInteger(m.z) &&
              Math.abs(e.x - m.x) + Math.abs(e.z - m.z) === 1) spot.mate = { x: m.x, y: m.y, z: m.z }
          if (typeof e.foodScope === 'string' && Object.keys(contents).length === items.length) spot.foodScope = e.foodScope
        }
        out.push(spot)
        trimChests(out)
      }
    }
  } catch (_) { /* chests best-effort */ }
  return out
}

function skipOf(v) {
  const out = []
  try {
    if (Array.isArray(v)) {
      const seen = new Set()
      for (const n of v) {
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= BUILD_SKIP_MAX) continue
        if (seen.has(n)) continue
        seen.add(n)
        out.push(n)
      }
    }
  } catch (_) { /* skip best-effort */ }
  return out
}

// L2 park episode + day history (idkcraft-vmzq.3): { at, auto, diag } and
// { day, n }. Sanitized both ways like the rest of the record: a far-future
// at clamps to now (it still expires on time), diag caps at 200 chars, day
// must be a UTC date. Additive: old docs lack the keys.
const TASK_PARK_DIAG_MAX = 200
function taskParkOf(v) {
  try {
    if (!v || typeof v !== 'object') return null
    const at = num(v.at)
    if (at === null || at <= 0) return null
    const raw = typeof v.diag === 'string' && v.diag ? v.diag : 'unknown'
    return { at: Math.min(at, Date.now()), auto: v.auto === true, diag: raw.slice(0, TASK_PARK_DIAG_MAX) }
  } catch (_) {
    return null
  }
}
// Restart re-arm (idkcraft-neuc.40): a latched (owner-wait) park restored
// from disk becomes one auto retry on its 60-min timer — a deploy may have
// fixed what stalled, and nothing else unparked it. parkHist keeps the day
// count, so the next park that day latches again: one try per restart.
// Only parks from before this process (revmux 01): the join loop restores
// on every reconnect, and a rejoin must not re-arm a latch it set itself.
const BOOT_AT = Date.now()
function rearmPark(rec) {
  if (rec && rec.taskPark && rec.taskPark.at < BOOT_AT) rec.taskPark.auto = true
  return rec
}
function parkHistOf(v) {
  try {
    if (!v || typeof v !== 'object') return null
    if (typeof v.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.day)) return null
    const n = num(v.n)
    if (n === null || n < 1) return null
    return { day: v.day, n: Math.min(Math.floor(n), 99) }
  } catch (_) {
    return null
  }
}

// Plan-B switch stamp (vmzq.21): the at-time rides with the parked flag
// so a restart mid-switch resumes the timer instead of fossilizing the
// park as owner-stopped. The duration stays code-side (read from
// GOAL_PLANB_SWITCH_MS at expiry time), so a hand-edited far-future
// stamp cannot freeze a goal.
function planbOf(v) {
  try {
    if (!v || typeof v !== 'object') return null
    const at = num(v.at)
    if (at === null || at <= 0) return null
    return { at: Math.min(at, Date.now()) }
  } catch (_) {
    return null
  }
}

// Castle residence ref (g0z.29): { site, rot, blueprintVersion } of a
// complete castle, validated like castleOf. Four things stay apart: home
// kind ('castle'), house v (1|2), castle blueprintVersion, doc VERSION.
function castleRefOf(c) {
  try {
    if (!c || typeof c !== 'object') return null
    const site = pt(c.site)
    if (!site || ![site.x, site.y, site.z].every(Number.isInteger)) return null
    if (!Number.isInteger(c.rot) || c.rot < 0 || c.rot > 3 || !Number.isInteger(c.blueprintVersion)) return null
    return { site, rot: c.rot, blueprintVersion: c.blueprintVersion }
  } catch (_) {
    return null
  }
}

function homeOf(h) {
  if (!h || !h.site) return null
  // A castle home whose ref is broken is dropped, never read as a hut at
  // the castle's corner.
  const ref = h.kind === 'castle' ? castleRefOf(h.castle) : null
  if (h.kind === 'castle' && !ref) return null
  const site = ref ? new Vec3(ref.site.x, ref.site.y, ref.site.z) : v3(h.site)
  if (!site) return null
  const out = { site, interior: null, door: v3(h.door), table: v3(h.table), built: h.built === true, v: h && h.v === 2 ? 2 : 1 }
  if (ref) { out.kind = 'castle'; out.rot = ref.rot; out.castle = ref }
  if (!ref && !out.built) {
    if (Number.isSafeInteger(h.ownerBuildRetryAt) && h.ownerBuildRetryAt > 0) out.ownerBuildRetryAt = h.ownerBuildRetryAt
    else if (h.ownerRequestedBuild === true) out.ownerRequestedBuild = true
  }
  // Task park (vmzq.3): a restart mid-park keeps the house veto, the
  // episode timer and the day count instead of wandering or freezing.
  try {
    if (h.parked === true) out.parked = true
    const tp = taskParkOf(h.taskPark)
    if (tp) out.taskPark = tp
    const ph = parkHistOf(h.parkHist)
    if (ph) out.parkHist = ph
    const pb = planbOf(h.planb)
    if (pb) out.planb = pb
  } catch (_) { /* park best-effort */ }
  try {
    const skip = skipOf(h.skip)
    if (skip.length) out.skip = skip
    const at = skipAtOf(h.skipAt, skip)
    if (skip.length && Object.keys(at).length) out.skipAt = at
  } catch (_) { /* skip best-effort */ }
  // Bedroom bed claims (idkcraft-ybt): without these a restart drops sleptA
  // until the next sleep, and the respawn log under-claims (plain instead of
  // (bed)) for the window. Additive like gear: old docs simply lack the keys;
  // verified ghosts still retract on the next beds tick. Only strict shapes
  // persist — a hand-edited file must not inject claims.
  try {
    const bedA = v3(h.bedA)
    if (bedA) out.bedA = bedA
    const bedB = v3(h.bedB)
    if (bedB) out.bedB = bedB
    const bedPlaced = v3(h.bedPlaced) // a night lay outside the bedrooms, reused (knownBed)
    if (bedPlaced) out.bedPlaced = bedPlaced
    if (h.sleptA === true) out.sleptA = true
  } catch (_) { /* claims best-effort */ }
  try {
    if (h.interior && h.interior.min && h.interior.max) {
      const min = v3(h.interior.min)
      const max = v3(h.interior.max)
      if (min && max) out.interior = { min, max }
    }
  } catch (_) { /* interior best-effort */ }
  return out
}

// Castle project (idkcraft-g0z.3): { site, rot, blueprintVersion, phase,
// blocked, parked } — progress lives in the world, so this is all a restart
// needs. Sanitized both ways like the home record: integer site, rot 0..3,
// a known phase, blocked entries '<v>:<idx>' -> { tries, until, why? }.
const CASTLE_PHASES = new Set(['prep', 'body', 'moat', 'complete'])
const CASTLE_BLOCKED_MAX = 4096
// An explicit farm can be saved before its first tick chooses a site.
function farmOf(f) {
  const s = f && f.site
  if (s ? ![s.x, s.y, s.z].every(Number.isFinite) : f?.ordered !== true) return null
  const out = { built: !!s && f.built === true, ordered: f.ordered === true }
  if (f.pasture === true && s) {
    out.pasture = true
    if (f.previousFarm && !f.previousFarm.pasture) out.previousFarm = farmOf(f.previousFarm)
  }
  if (f.fleetFarm === true) out.fleetFarm = true
  if (s && !out.built && f.repairing === true) out.repairing = true
  if (s) out.site = { x: s.x | 0, y: s.y | 0, z: s.z | 0 }
  // h0lo.55: accepted farm gaps, by world cell (not plan index: the prep prefix can change)
  const keys = (a) => a.filter((k) => typeof k === 'string' && /^-?\d+,-?\d+,-?\d+\/[a-z]+$/.test(k)).slice(0, 400)
  if (s && Array.isArray(f.gapKeys)) out.gapKeys = keys(f.gapKeys)
  // h0lo.61: the unhydrated subset, owed again once the water lands
  if (s && Array.isArray(f.dryKeys) && f.dryKeys.length) out.dryKeys = keys(f.dryKeys)
  if (typeof f.deferredForCastle === 'string' && /^[0-9a-f-]{36}$/.test(f.deferredForCastle)) out.deferredForCastle = f.deferredForCastle
  // owner provenance survives a restart (no auto-relocation of an owner's spot)
  if (f.at && [f.at.x, f.at.y, f.at.z].every(Number.isFinite)) out.at = { x: f.at.x | 0, y: f.at.y | 0, z: f.at.z | 0 }
  return out
}

function castleOf(c) {
  try {
    if (!c || typeof c !== 'object') return null
    const site = pt(c.site)
    if (!site || ![site.x, site.y, site.z].every(Number.isInteger)) return null
    const rot = Number.isInteger(c.rot) && c.rot >= 0 && c.rot <= 3 ? c.rot : 0
    const out = { site, rot, phase: CASTLE_PHASES.has(c.phase) ? c.phase : 'body', blocked: {}, parked: c.parked === true }
    // Task park (vmzq.3): the episode timer and day count ride with the
    // parked flag (additive; owner parks have neither key).
    try {
      const tp = taskParkOf(c.taskPark)
      if (tp) out.taskPark = tp
      const ph = parkHistOf(c.parkHist)
      if (ph) out.parkHist = ph
      const pb = planbOf(c.planb)
      if (pb) out.planb = pb
    } catch (_) { /* park best-effort */ }
    if (Number.isInteger(c.blueprintVersion)) out.blueprintVersion = c.blueprintVersion
    // Adopted as the residence once (g0z.29): never re-selected over a home
    // the owner chose later.
    if (c.residence === true) out.residence = true
    if (c.adopted === true) out.adopted = true
    if (out.adopted && ['repair', 'tidy'].includes(c.pendingMaintenance)) out.pendingMaintenance = c.pendingMaintenance
    // Tidy visit stamp (g0z.62), clamped to now: a future stamp would
    // silence the tidy trip.
    if (Number.isInteger(c.visitedAt) && c.visitedAt >= 0) out.visitedAt = Math.min(c.visitedAt, Date.now())
    // Stairs relay (g0z.48): the upgrade record rides along, so a restart
    // mid-upgrade keeps reporting it (phase/blocked resume as usual).
    if (c.upgrade && typeof c.upgrade === 'object' && Number.isInteger(c.upgrade.from) && c.upgrade.from >= 1 &&
        Number.isInteger(c.upgrade.at) && c.upgrade.at >= 0) {
      out.upgrade = { from: c.upgrade.from, at: c.upgrade.at }
    }
    const entrance = c.quarryEntrance
    if (entrance && typeof entrance.world === 'string' && entrance.world.length <= 512 &&
        [entrance.x, entrance.y, entrance.z, entrance.floor].every(Number.isSafeInteger) && entrance.floor >= 0) {
      out.quarryEntrance = { world: entrance.world, x: entrance.x, y: entrance.y, z: entrance.z, floor: entrance.floor }
    }
    // Quarry frame latch (idkcraft-vmzq.20): one staircase base per side
    // (null = unprobed). A restart resumes the same frame instead of
    // re-probing dug floors as ground and walking the trench down.
    // Eight entries since the second ring (idkcraft-vmzq.31, 4..7 are
    // ring 1); a pre-ring latch of 4 pads with nulls.
    if (Array.isArray(c.quarryBase) && (c.quarryBase.length === 4 || c.quarryBase.length === 8) &&
        c.quarryBase.every((b) => b === null || Number.isInteger(b))) {
      out.quarryBase = [...c.quarryBase]
      while (out.quarryBase.length < 8) out.quarryBase.push(null)
    }
    // Quarry-down pit frames (idkcraft-vmzq.46): {x,z,dx,dz,lx,lz,base,dead}
    // per tried spot, latched like quarryBase (a restart resumes the frame
    // instead of re-probing dug floors as ground); dead pits stay abandoned.
    // The cap mirrors castlefetch PIT_MAX (a require would cycle).
    if (Array.isArray(c.quarryPits) && c.quarryPits.length <= 64) {
      const pits = []
      for (const e of c.quarryPits) {
        if (!e || typeof e !== 'object') continue
        if (!Number.isInteger(e.x) || !Number.isInteger(e.z) || !Number.isInteger(e.base)) continue
        if (![e.dx, e.dz, e.lx, e.lz].every((v) => v === 0 || v === 1 || v === -1)) continue
        pits.push({ x: e.x, z: e.z, dx: e.dx, dz: e.dz, lx: e.lx, lz: e.lz, base: e.base, dead: e.dead === true })
      }
      out.quarryPits = pits
    }
    if (c.blocked && typeof c.blocked === 'object') {
      for (const k of Object.keys(c.blocked).slice(0, CASTLE_BLOCKED_MAX)) {
        const e = c.blocked[k]
        if (!/^\d+:\d+$/.test(k) || !e || typeof e !== 'object') continue
        const tries = num(e.tries)
        const until = num(e.until)
        const ever = Number.isInteger(e.ever) && e.ever > 0 ? e.ever : 0
        // A requeued hole (tries reset to 0) keeps its lifetime strikes (castle built check).
        if (tries === null || until === null || (tries < 1 && !ever)) continue
        // Clamped to the executor's backoff cap (10 min): a hand-edited
        // far-future stamp must not freeze a cell. The why rides along
        // (g0z.23): the stuck line needs it after a restart; anything but
        // a short reason token stays dropped.
        out.blocked[k] = { tries: Math.floor(tries), until: Math.min(until, Date.now() + 600000) }
        if (typeof e.why === 'string' && /^[a-z0-9_-]{1,64}$/.test(e.why)) out.blocked[k].why = e.why
        // Retired holes stay retired (vmzq.27 revmux 02): without the flag
        // a rejoin re-waits retired holes up to the clamped backoff.
        if (e.retired === true) out.blocked[k].retired = true
        if (ever) out.blocked[k].ever = ever
        if (Number.isInteger(e.requeues) && e.requeues > 0) out.blocked[k].requeues = Math.min(e.requeues, 4) // h0lo.47 backoff step
        // qxql.19: keep the optional lifetime recovery budget across
        // restarts; legacy entries without it still start at zero.
        if (Number.isInteger(e.recoveries) && e.recoveries > 0) out.blocked[k].recoveries = Math.min(e.recoveries, 2)
        // qxql.30: the budget's window start rides along (never in the future).
        if (Number.isFinite(e.recoveredAt) && e.recoveredAt > 0) out.blocked[k].recoveredAt = Math.min(e.recoveredAt, Date.now())
        // Consecutive-protected streak (idkcraft-v0vy): the count rides
        // along so a restart resumes fast-retire instead of re-climbing
        // from zero. Capped well above the retire threshold; blockCell
        // recomputes it on the next strike anyway.
        if (e.why === 'protected' && Number.isInteger(e.prot) && e.prot > 0) out.blocked[k].prot = Math.min(e.prot, 8)
      }
    }
    return out
  } catch (_) {
    return null
  }
}

// Sheepless latch (idkcraft-9qt0): beds' ctx.beds.noWool {fails, at}.
// Survives restart so the bot does not re-hunt after every deploy; strict
// shape, and a far-future stamp clamps to now (it still expires on time).
function sheepOf(v, now) {
  try {
    if (!v || typeof v !== 'object') return null
    const fails = num(v.fails)
    const at = num(v.at)
    if (fails === null || at === null || fails < 1 || at <= 0) return null
    return { fails: Math.min(Math.floor(fails), 99), at: Math.min(at, typeof now === 'number' ? now : Date.now()) }
  } catch (_) {
    return null
  }
}

// Flat job (idkcraft-vewo.8): the square fixed at order time survives a
// deploy; progress does not (the restored episode rescans). Strict shape.
function flatOf(v) {
  try {
    if (!v || typeof v !== 'object') return null
    const { cx, cz, r, yTop, level, by } = v
    if (![cx, cz, r, yTop].every(Number.isInteger) || r < 1) return null
    if (level !== null && !Number.isInteger(level)) return null
    if (typeof by !== 'string' || !/^\S{1,32}$/.test(by)) return null
    return { cx, cz, r, yTop, level, by }
  } catch (_) {
    return null
  }
}

// Pre-connect peek (vewo.8): a saved flat job skips the wait-for-players.
// No world check before login: a stale other-world file costs one
// join/leave cycle, then the 'end' save replaces it (save: staleFlat).
function hasFlat(file) {
  try {
    const doc = readDoc(file)
    return !!(doc && doc.v === VERSION && flatOf(doc.flat))
  } catch (_) {
    return false
  }
}

function sameSite(a, b) {
  try {
    return !!a && !!b && !!a.site && !!b.site &&
      a.site.x === b.site.x && a.site.y === b.site.y && a.site.z === b.site.z
  } catch (_) {
    return false
  }
}

function snapshot(bot, ctx, now) {
  const world = worldKey(bot)
  if (!world || !ctx) return null
  const t = typeof now === 'number' ? now : Date.now()
  const homes = []
  const cur = homeOf(ctx.home)
  if (cur) {
    // The live ctx.buildSkip is the current home's truth (ipn.10): the
    // deploy that used to drop it now carries it in the home record.
    try {
      const skip = skipOf(ctx.buildSkip)
      if (skip.length) cur.skip = skip
      else delete cur.skip
      const at = skipAtOf(ctx.buildSkipAt, skip)
      if (skip.length && Object.keys(at).length) cur.skipAt = at
      else delete cur.skipAt
    } catch (_) { /* skip best-effort */ }
    homes.push(cur)
  }
  let items = []
  try {
    const mem = ctx.resources
    if (mem && mem.items instanceof Map) {
      for (const r of mem.items.values()) {
        if (!r || typeof r.name !== 'string') continue
        const p = pt(r)
        if (!p) continue
        // atl.16: at + exposed survive the restart (bring prices memory
        // by age, and unloaded chunks cannot recompute exposure). Only
        // booleans persist — a pre-flag cell writes no key at all.
        const rec = { x: p.x, y: p.y, z: p.z, name: r.name }
        const at = num(r.at)
        if (at !== null) rec.at = at
        if (typeof r.exposed === 'boolean') rec.exposed = r.exposed
        items.push(rec)
      }
      items = items.slice(-resources.MAX_ITEMS)
    }
  } catch (_) { /* resources best-effort */ }
  let visited = []
  try {
    const e = ctx.explore
    if (e && e.visited instanceof Set) {
      visited = [...e.visited].filter((k) => typeof k === 'string' && /^-?\d+,-?\d+$/.test(k))
      visited = visited.slice(-VISITED_MAX)
    }
  } catch (_) { /* visited best-effort */ }
  // Tri-state (p4s): a remembered name, null for an explicit revoke, and
  // undefined for a ctx that never restored — only the revoke may clear.
  let follow
  try {
    if (ctx && typeof ctx.followName === 'string' && ctx.followName) follow = ctx.followName
    else if (ctx && ctx.followName === null) follow = null
  } catch (_) { /* follow best-effort */ }
  let spots = []
  try {
    const mem = ctx.danger
    if (mem && Array.isArray(mem.spots)) {
      for (const s of mem.spots) {
        const p = pt(s)
        if (!p) continue
        const at = num(s.at)
        if (at === null || t - at > danger.TTL_MS) continue
        const spot = { x: p.x, y: p.y, z: p.z, at }
        const r = num(s.r) // 9kd: wide water-death discs survive restart; default marks stay shapeless
        if (r !== null && r > 0 && r !== danger.AVOID_RADIUS) spot.r = r
        if (s.fall === true) spot.fall = true // neuc.65.6: the fall disc keeps its path cost
        spots.push(spot)
      }
      spots = spots.slice(-danger.MAX_SPOTS)
    }
  } catch (_) { /* danger best-effort */ }
  // Gear ledger (ipn.3 round-2): without it every rejoin reforges the
  // owner's pieces (and orphaned in-flight goods lose their finished
  // record). Omitted when empty, like follow.
  let gear
  try {
    const gm = gearMaps({ given: ctx.gearGiven, finished: ctx.gearFinished, made: ctx.gear && ctx.gear.made })
    // The unhanded claim rides with the ledger (revmux 02-review): tossed()
    // reads an empty haul as proof of handover, so a rejoin without the
    // haul flips a death-lost piece to handed. Only ledger names persist -
    // forage loot haul stays session-scoped (deliver's domain, untouched).
    try {
      if (ctx.haul && typeof ctx.haul === 'object') {
        const haul = {}
        for (const n of new Set([...Object.keys(gm.made), ...Object.keys(gm.finished)])) {
          const c = ctx.haul[n]
          if (typeof c === 'number' && Number.isFinite(c) && c > 0) haul[n] = Math.floor(c)
        }
        gm.haul = haul
      }
    } catch (_) { /* haul best-effort */ }
    if (gearCount(gm) > 0) gear = gm
  } catch (_) { /* gear best-effort */ }
  // Castle (g0z.3), tri-state like follow: a record, null for an explicit
  // 'castle forget', undefined for a ctx that never restored (save keeps
  // the file's record then).
  let castle, fleetCastle
  try {
    if (ctx.castle === null) { castle = null; fleetCastle = null }
    else if (ctx.castle?.fleetProject) {
      fleetCastle = localFleetCastle(ctx.castle)
      if (ctx.castle.fleetTower) castle = null
    } else if (ctx.castle) { castle = castleOf(ctx.castle) || undefined; fleetCastle = null }
  } catch (_) { /* castle best-effort */ }
  // h0lo.74: the castle a lighthouse shelved, tri-state like castle.
  let castleShelf
  try { castleShelf = ctx.castleShelf === null ? null : ctx.castleShelf ? savedShelf(ctx.castleShelf) || undefined : undefined } catch (_) { /* best-effort */ }
  let sheep
  try { sheep = sheepOf(ctx.beds && ctx.beds.noWool, t) || undefined } catch (_) { /* latch best-effort */ }
  // Flat (vewo.8), tri-state like castle: a running job, null once it
  // finished/stopped (a parked episode is stopped), undefined untouched.
  let flat
  try {
    const f = ctx.flat
    if (f === null || (f && f.parked)) flat = null
    else if (f) flat = flatOf({ cx: f.cx, cz: f.cz, r: f.r, yTop: f.yTop, level: f.fixedLevel == null ? null : f.fixedLevel, by: f.by }) || undefined
  } catch (_) { /* flat best-effort */ }
  // Remembered chests (0jvh follow-up), tri-state like follow: an array
  // (possibly empty after an explicit clear), undefined for a ctx that
  // never restored — save keeps the file's record then.
  let chests
  try {
    if (Array.isArray(ctx.chests)) chests = chestSpotsOf(ctx.chests)
  } catch (_) { /* chests best-effort */ }
  const foodChestRoutes = Array.isArray(ctx.foodChestRoutes) ? foodRoutes.routesOf(ctx.foodChestRoutes, t) : undefined
  // Episodes (8hpy.5): undefined for a ctx that never recorded — save keeps the file's list.
  const episodes = Array.isArray(ctx.episodes) ? require('./episodes').of(ctx.episodes) : undefined
  // Farm (qphv.1): undefined for a ctx without one — save keeps the file's record.
  const farm = farmOf(ctx.farmBuild) || undefined
  const funProject = savedProject(ctx.funProject) || undefined
  const litter = Array.isArray(ctx.litter) ? require('./litter').entriesOf(ctx.litter) : undefined
  const scars = Array.isArray(ctx.scars) ? require('./scars').entriesOf(ctx.scars) : undefined
  const flatSurfaces = require('./flat-surfaces').saved(ctx.flatSurfaces)
  const treeQueue = trees.records(bot, ctx.treeQueue, t, true)
  return { v: VERSION, world, treeQueue, ...(flatSurfaces.length && { flatSurfaces }), savedAt: t, homes, resources: items, visited, danger: spots, follow, gear, castle, castleShelf, fleetCastle, sheep, flat, chests, foodChestRoutes, episodes, farm, funProject, litter, scars }
}

// Gear ledger maps, sanitized both ways (own write, but a hand-edited
// file must not inject shapes): { given: {name: n}, finished: {name: n},
// made: {name: true}, haul: {name: n} }. Additive: old docs simply lack
// the key (and lack haul: a pre-fix file still forgives a death-loss, the
// crash-window class, exactly once).
function gearMaps(src) {
  const out = { given: {}, finished: {}, made: {}, haul: {} }
  try {
    const pick = (v, num) => {
      const o = {}
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k, n] of Object.entries(v)) {
          if (typeof k !== 'string' || k.length === 0 || k.length > 64) continue
          if (num) {
            if (typeof n === 'number' && Number.isFinite(n) && n >= 0) o[k] = Math.floor(n)
          } else if (n === true) o[k] = true
        }
      }
      return o
    }
    const o = src || {}
    out.given = pick(o.given, true)
    out.finished = pick(o.finished, true)
    out.made = pick(o.made, false)
    out.haul = pick(o.haul, true)
  } catch (_) { /* gear best-effort */ }
  return out
}

function gearCount(gm) {
  try {
    return Object.keys(gm.given).length + Object.keys(gm.finished).length + Object.keys(gm.made).length + Object.keys(gm.haul || {}).length
  } catch (_) {
    return 0
  }
}

function readDoc(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// Save ctx stores to file (default: memory file for this bot). Atomic
// tmp+rename; never creates directories (the volume/Dockerfile provide the
// dir, so a missing dir just fails clean). Merges the previous homes list
// of the same world — the bot keeps one current home, the file keeps the
// list with current last. Returns true on write.
function save(bot, ctx, file, now) {
  let f = null
  let tmp = null
  try {
    let doc = snapshot(bot, ctx, now)
    if (!doc) return false
    // An empty snapshot carries no information (revmux 01-review): writing
    // it would clobber a real file with nothing — e.g. an 'end' before the
    // spawn handler ever restored. Skip the write entirely.
    const empty = !doc.flatSurfaces?.length && !doc.homes.length && !doc.resources.length && !doc.visited.length && !doc.danger.length && !doc.follow && !doc.gear && !doc.castle && !doc.castleShelf &&!doc.fleetCastle && !doc.sheep && !doc.flat && !(doc.chests && doc.chests.length) && !doc.foodChestRoutes?.length && !(doc.episodes && doc.episodes.length) && !doc.farm && !doc.funProject && !doc.litter?.length && !doc.scars?.length
    f = file || fileFor(process.env, bot && bot.username)
    let prev = null
    try {
      prev = readDoc(f)
      if (prev && prev.v === VERSION && prev.world === doc.world && Array.isArray(prev.homes)) {
        const cur = doc.homes[doc.homes.length - 1]
        const merged = prev.homes.filter((h) => homeOf(h) && (cur ? !sameSite(h, cur) : true))
        if (cur) merged.push(cur)
        doc.homes = merged.slice(-HOMES_MAX)
      }
    } catch (_) { /* first save, corrupt or other world: fresh list */ }
    // A follow revocation is information too: an explicit null clears the
    // stored target, but an unrestored ctx (undefined) never wipes the file
    // on a pre-spawn end/kicked/error save (p4s majors).
    const prevFollow = prev && typeof prev.follow === 'string' && prev.follow ? prev.follow : null
    // Castle: undefined keeps the same world's record, null drops it — and
    // a drop is information like a follow revoke.
    const prevCastle = prev && prev.v === VERSION && prev.world === doc.world ? castleOf(prev.castle) : null
    // Same-world gate as the castle: restore ignores another world's name.
    if (doc.follow === undefined && prevFollow && prev.v === VERSION && prev.world === doc.world) doc.follow = prevFollow
    if (doc.castle === undefined && prevCastle) doc.castle = prevCastle
    const prevShelf = prev && prev.v === VERSION && prev.world === doc.world ? savedShelf(prev.castleShelf) : null
    if (doc.castleShelf === undefined && prevShelf) doc.castleShelf = prevShelf
    const prevFleet = prev?.v === VERSION && prev.world === doc.world && prev.fleetCastle
    if (doc.fleetCastle === undefined && prevFleet) doc.fleetCastle = prevFleet
    if (!doc.flatSurfaces && prev?.world === doc.world && prev.v === VERSION && prev.flatSurfaces) {
      doc.flatSurfaces = require('./flat-surfaces').saved(prev.flatSurfaces)
    }
    const prevTrees = prev?.v === VERSION && prev.world === doc.world && prev.treeQueue
    if (doc.treeQueue === undefined && prevTrees) doc.treeQueue = prevTrees
    const prevFlat = prev && prev.v === VERSION && prev.world === doc.world ? flatOf(prev.flat) : null
    if (doc.flat === undefined && prevFlat) doc.flat = prevFlat
    // Chests: an unrestored ctx (undefined) never wipes the file's record.
    const prevChests = prev && prev.v === VERSION && prev.world === doc.world ? chestSpotsOf(prev.chests) : null
    if (doc.chests === undefined && prevChests && prevChests.length) doc.chests = prevChests
    const prevRoutes = prev?.v === VERSION && prev.world === doc.world ? foodRoutes.fromDocument(prev, doc.savedAt) : []
    const clearedRoutes = prevRoutes.length > 0 && doc.foodChestRoutes?.length === 0
    if (doc.foodChestRoutes === undefined && prevRoutes.length) doc.foodChestRoutes = prevRoutes
    if (doc.farm === undefined && prev && prev.v === VERSION && prev.world === doc.world && farmOf(prev.farm)) doc.farm = farmOf(prev.farm)
    if (doc.funProject === undefined && prev && prev.v === VERSION && prev.world === doc.world) doc.funProject = savedProject(prev.funProject) || undefined
    if (doc.litter === undefined && prev && prev.v === VERSION && prev.world === doc.world && Array.isArray(prev.litter)) doc.litter = prev.litter
    if (doc.scars === undefined && prev && prev.v === VERSION && prev.world === doc.world && Array.isArray(prev.scars)) doc.scars = prev.scars
    if (doc.episodes === undefined && prev && prev.v === VERSION && prev.world === doc.world && Array.isArray(prev.episodes)) doc.episodes = prev.episodes
    // Another world's flat would make main() rejoin an empty server forever
    // (hasFlat cannot check the world before login): replace that file.
    const staleFlat = !!(prev && prev.flat && !prevFlat)
    const clearedLitter = !!(prev?.litter?.length && doc.litter?.length === 0)
    const clearedScars = !!(prev?.scars?.length && doc.scars?.length === 0)
    if (empty && !clearedRoutes && !clearedLitter && !clearedScars &&!staleFlat && !(prevFollow && doc.follow === null) && !(prevCastle && doc.castle === null) && !(prevShelf && doc.castleShelf === null) &&!(prevFleet && doc.fleetCastle === null) && !(prevFlat && doc.flat === null)) {
      // A tree-only update must never erase unrelated memory on a
      // disconnect before the other stores were restored.
      if (!Array.isArray(ctx.treeQueue) || (!doc.treeQueue?.length && !prevTrees?.length)) return false
      if (prev?.v === VERSION && prev.world === doc.world) {
        doc = { ...prev, savedAt: doc.savedAt, treeQueue: doc.treeQueue }
      }
    }
    tmp = `${f}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(doc))
    fs.renameSync(tmp, f)
    lastSave = { at: doc.savedAt, path: f }
    return true
  } catch (_) {
    if (tmp) {
      try { fs.unlinkSync(tmp) } catch (_) { /* tmp best-effort */ }
    }
    return false
  }
}

// Restore file stores into ctx. Adopt-before-restore is the caller's job:
// this only fills ctx.home (last stored home), resources, explore visited,
// danger (expired marks dropped) and remembered chests. Returns counts, or
// null when there is no usable memory (missing/corrupt/other-world file).
// Never throws.
function restore(bot, ctx, file, now) {
  try {
    if (!ctx) return null
    const f = file || fileFor(process.env, bot && bot.username)
    const doc = readDoc(f)
    if (!doc || doc.v !== VERSION || typeof doc.world !== 'string') return null
    const world = worldKey(bot)
    if (!world || doc.world !== world) return null
    const t = typeof now === 'number' ? now : Date.now()
    const out = { homes: 0, resources: 0, visited: 0, danger: 0, follow: 0, gear: 0, castle: 0, sheep: 0, flat: 0, chests: 0 }
    trees.restore(bot, ctx, doc.treeQueue, t)
    if (Array.isArray(doc.episodes)) ctx.episodes = require('./episodes').of(doc.episodes)
    const sheep = sheepOf(doc.sheep, t)
    if (sheep) {
      if (!ctx.beds || typeof ctx.beds !== 'object') ctx.beds = {}
      ctx.beds.noWool = sheep
      out.sheep = 1
    }
    // Castle (g0z.3): a restart resumes the project as stored — the
    // order-time site checks never re-run over it.
    const farm = farmOf(doc.farm)
    if (farm) ctx.farmBuild = farm
    const funProject = savedProject(doc.funProject)
    if (funProject) ctx.funProject = funProject
    let castle = castleOf(doc.castle)
    if (!castle && doc.fleetCastle && fleet.role(bot) === 'member') {
      const status = fleet.status(bot, doc.fleetCastle)
      if (status === 'current') castle = localFleetCastle(doc.fleetCastle)
      else if (status === 'remodel') castle = remodeledCastle(bot, doc.fleetCastle)
      else if (status !== 'ended') ctx.fleetCastleAway = localFleetCastle(doc.fleetCastle)
    }
    if (castle) {
      ctx.castle = rearmPark(castle)
      out.castle = 1
    }
    // h0lo.74: a shelved castle waits under its lighthouse; without one it is the project again.
    const shelf = savedShelf(doc.castleShelf)
    if (shelf) {
      if (require('./castle').isLighthouse((castle || ctx.fleetCastleAway)?.blueprintVersion)) ctx.castleShelf = rearmPark(shelf)
      else if (!castle) { ctx.castle = rearmPark(shelf); out.castle = 1 } else ctx.castleShelf = null // stray shelf next to a castle: dropped
    }
    // vewo.8: parked, not live — the spawn handler resumes it last
    // (ticker.resumeFlat), after the startup follow/stop that clear ctx.flat.
    if (doc.flatSurfaces) ctx.flatSurfaces = require('./flat-surfaces').saved(doc.flatSurfaces)
    const flat = flatOf(doc.flat)
    if (flat) {
      ctx.flatSaved = flat
      out.flat = 1
    }
    // Remembered chests (0jvh follow-up): only a non-empty record lands
    // (the visited/danger pattern) — an empty list leaves ctx.chests
    // untouched, so nothing ever invents an empty array over one.
    ctx.foodChestRoutes = foodRoutes.fromDocument(doc, t)
    // h0lo.64: the temporary-block ledger, merged under any fresh entries.
    const litter = require('./litter').entriesOf(doc.litter)
    if (litter.length) ctx.litter = litter.concat(Array.isArray(ctx.litter) ? ctx.litter : [])
    const scars = require('./scars').entriesOf(doc.scars) // mhv0.1: dug-terrain ledger, same merge
    if (scars.length) ctx.scars = scars.concat(Array.isArray(ctx.scars) ? ctx.scars : [])
    const chests = chestSpotsOf(doc.chests)
    if (chests.length) {
      // Older observations have no dimension provenance. They can supply
      // positions and generic stock, but are unknown to food recovery.
      for (const chest of chests) if (chest.contents && !chest.foodScope) chest.foodScope = null
      ctx.chests = chests
      out.chests = chests.length
    }
    if (typeof doc.follow === 'string' && doc.follow) {
      ctx.followName = doc.follow
      out.follow = 1
    }
    if (doc.gear && typeof doc.gear === 'object') {
      const gm = gearMaps(doc.gear)
      if (gearCount(gm) > 0) {
        ctx.gearGiven = gm.given
        ctx.gearFinished = gm.finished
        if (!ctx.gear || typeof ctx.gear !== 'object') ctx.gear = {}
        ctx.gear.made = gm.made
        // Restore enforces the same ledger-names filter as save (revmux
        // 03-review): a hand-written doc must not inject a haul claim for a
        // name the ledger never made (e.g. forage loot deliver would toss).
        for (const [n, c] of Object.entries(gm.haul)) {
          if (!(c > 0) || (!gm.made[n] && !(n in gm.finished))) continue
          if (!ctx.haul || typeof ctx.haul !== 'object') ctx.haul = {}
          ctx.haul[n] = c
        }
        out.gear = gearCount(gm)
      }
    }
    if (Array.isArray(doc.homes) && doc.homes.length) {
      // The hut to fall back to when a castle residence is forgotten
      // (g0z.29): the newest non-castle home of the history.
      for (let i = doc.homes.length - 1; i >= 0; i--) {
        const hh = homeOf(doc.homes[i])
        if (hh && hh.kind !== 'castle') {
          delete hh.ownerRequestedBuild // a fallback residence is not an active order
          delete hh.ownerBuildRetryAt
          ctx.hutHome = hh
          break
        }
      }
      let h = homeOf(doc.homes[doc.homes.length - 1])
      // A castle home lives only while its castle does: after a forget the
      // record lingers in the history (save keeps every home), and must
      // not come back as the residence over a new order (01-review).
      const c = ctx.castleShelf || ctx.castle
      if (h && h.kind === 'castle' && !(c && c.site && c.site.x === h.castle.site.x && c.site.y === h.castle.site.y &&
          c.site.z === h.castle.site.z && c.rot === h.castle.rot)) h = ctx.hutHome || null
      if (h) {
        ctx.home = rearmPark(h)
        // The record's skips are this home's (ipn.10): a deploy mid-build
        // resumes past the given-up cells instead of re-looping them.
        try {
          ctx.buildSkip = skipOf(h.skip)
          ctx.buildSkipAt = skipAtOf(h.skipAt, ctx.buildSkip)
        } catch (_) { /* skip best-effort */ }
        out.homes = Math.min(doc.homes.length, HOMES_MAX)
      }
    }
    if (Array.isArray(doc.resources) && doc.resources.length) {
      const spots = []
      for (const r of doc.resources) {
        if (!r || typeof r.name !== 'string') continue
        const p = pt(r)
        if (!p) continue
        // atl.16: at restores per-cell (noteSpots honors s.at); a missing
        // exposed key stays undefined — a pre-flag record, not buried.
        const rec = { x: p.x, y: p.y, z: p.z, name: r.name }
        const at = num(r.at)
        if (at !== null) rec.at = at
        if (typeof r.exposed === 'boolean') rec.exposed = r.exposed
        spots.push(rec)
      }
      if (spots.length) {
        resources.noteSpots(ctx, spots, t)
        out.resources = resources.count(ctx)
      }
    }
    if (Array.isArray(doc.visited) && doc.visited.length) {
      const set = new Set(doc.visited.filter((k) => typeof k === 'string' && /^-?\d+,-?\d+$/.test(k)))
      if (set.size) {
        if (!ctx.explore || typeof ctx.explore !== 'object') ctx.explore = { visited: set }
        else ctx.explore.visited = set
        out.visited = set.size
      }
    }
    if (Array.isArray(doc.danger) && doc.danger.length) {
      const spots = []
      for (const s of doc.danger) {
        const p = pt(s)
        if (!p) continue
        const at = num(s.at)
        if (at === null || t - at > danger.TTL_MS) continue
        const spot = { x: p.x, y: p.y, z: p.z, at }
        const r = num(s.r) // 9kd: pre-fix files simply lack r and read as default
        if (r !== null && r > 0 && r !== danger.AVOID_RADIUS) spot.r = r
        if (s.fall === true) spot.fall = true // neuc.65.6: the fall disc keeps its path cost
        spots.push(spot)
      }
      if (spots.length) {
        ctx.danger = { spots: spots.slice(-danger.MAX_SPOTS) }
        out.danger = ctx.danger.spots.length
      }
    }
    return out
  } catch (_) {
    return null
  }
}

// Periodic tick save: at most one write per SAVE_MIN_MS per file. Returns
// true only when it wrote.
let lastSave = { at: 0, path: null }
function saveThrottled(bot, ctx, now) {
  try {
    const t = typeof now === 'number' ? now : Date.now()
    const f = fileFor(process.env, bot && bot.username)
    if (f === lastSave.path && t - lastSave.at < SAVE_MIN_MS) return false
    const ok = save(bot, ctx, f, t)
    // A failed save (no world key, missing dir, empty snapshot) retries at
    // most once per window instead of once per tick.
    if (!ok) lastSave = { at: t, path: f }
    return ok
  } catch (_) {
    return false
  }
}

// Known castles (idkcraft-g0z.59, g0z.63): every other bot's file on the
// shared volume (the dir of this bot's file) is READ, never written; the
// complete v2+ castles of the same world land in ctx.knownCastles =
// [ctx.castle?, ...peers] (own first) — the castle apron guards
// (castle.inCastleApron) fire around all of them, so a swarm helper or V2
// never pillars beside a castle it does not own. ctx.peerCastle stays the
// BOT_CASTLE_PEER entry, which only the night residence reads
// (residence.nightHome, goal castleBandHome); neither becomes ctx.castle,
// so no castle work, residence switch or save touches them. Re-read at most
// once per SAVE_MIN_MS: a castle a peer completes later lands without a
// restart. A half-written or other-world file reads nothing.
let peerAt = 0
function savedShelf(record) {
  return record?.fleetProject ? localFleetCastle(record) : castleOf(record)
}

function remodeledCastle(bot, record) {
  const { site, rot, world, dimension, fleetProject, fleetId, blueprintVersion, quarryEntrance } = record
  return localFleetCastle({ site, rot, world, dimension, fleetProject, fleetId, quarryEntrance,
    blueprintVersion: fleet.read(bot, fleet.ticketOf(record)).blueprintVersion, remodelFrom: blueprintVersion, phase: 'prep', blocked: {} })
}

function localFleetCastle(record) {
  const state = castleOf(record)
  if (!state) return null
  // Older complete tower saves did not distinguish a visit from a clean
  // site. Ask for one inspection, then persist the actual sweep verdict.
  if (state.phase === 'complete' && require('./castle').isLighthouse(state.blueprintVersion)) {
    state.upkeepOwed = record.upkeepOwed !== false
  }
  if (record.remodelFrom && require('./castle').isRemodel(record.remodelFrom, state.blueprintVersion)) state.remodelFrom = record.remodelFrom
  const { world, dimension, fleetProject, fleetId } = record
  return { ...state, world, dimension, fleetProject, fleetId, ...(record.fleetTower && { fleetTower: true }) }
}

// Hide the site from every ordinary goal while a different dimension or
// temporary volume error prevents verification. Restore the same membership
// on return; a positively retired anchor can be forgotten.
function syncFleetCastle(bot, ctx, forgetAway = false) {
  if (ctx.castle && !ctx.castle.fleetProject) { delete ctx.fleetCastleAway; return }
  const st = ctx.castle || ctx.fleetCastleAway
  if (!st) return
  const status = fleet.status(bot, st)
  if (status === 'remodel' && fleet.role(bot) === 'member') {
    const next = remodeledCastle(bot, st)
    delete ctx.fleetCastleAway
    if (ctx.ordersTicker) ctx.ordersTicker.setCastle(next)
    else ctx.castle = next
    console.log(`castle remodel v${st.blueprintVersion} -> v${next.blueprintVersion} phase=prep`)
  } else if (status === 'ended' || (forgetAway && status !== 'current')) {
    delete ctx.fleetCastleAway
    ctx.ordersTicker?.setCastle(null)
  } else if (status === 'current' && fleet.role(bot) === 'member') {
    ctx.castle = st
    delete ctx.fleetCastleAway
  } else {
    ctx.fleetCastleAway = st
    ctx.castle = undefined
  }
}

// The proposed footprint must also leave a peer's unfinished solo site and
// saved houses intact, even before they have visible walls.
function personalSites(bot, strict = false) {
  const dir = path.dirname(fileFor(process.env, bot.username))
  const world = worldKey(bot)
  const homes = [], castles = [], farms = []
  const roster = fleet.roster()
  for (const n of fs.readdirSync(dir).filter(n => !n.startsWith('.') && n.endsWith('.json'))) {
    let doc
    try { doc = readDoc(path.join(dir, n)) } catch (err) {
      if (err.code === 'ENOENT' || (!strict && err instanceof SyntaxError)) continue
      throw err
    }
    if (doc?.world !== world) continue
    if (doc.v !== VERSION) { if (strict) throw new Error('unreadable estate version'); continue }
    if (strict && doc.farm) {
      const farm = farmOf(doc.farm)
      if (!farm) throw new Error('unreadable farm estate')
      farms.push(farm)
      if (farm.previousFarm) farms.push(farm.previousFarm)
    }
    const c = castleOf(doc.castle)
    if (strict && doc.castle && !c) throw new Error('unreadable castle estate')
    if (c) castles.push(c)
    const shelf = castleOf(doc.castleShelf) // h0lo.74
    if (shelf) castles.push(shelf)
    if (strict && doc.homes && !Array.isArray(doc.homes)) throw new Error('unreadable home estates')
    // Retired swarm helpers left unstarted hut reservations in shared
    // memory. Only the fleet site survey can release those reservations.
    // The terrain check still rejects actual structures. Keep strict
    // estate reads (quarrying and shaft exits) and disk records intact.
    const owner = n.slice(0, -5)
    const retired = !strict && roster.includes(bot.username) && !roster.includes(owner) &&
      !(Number(process.env.BOT_SWARM_N) > 1) && /^IdkSwarm(?:[1-9]|[12]\d|3[0-2])$/.test(owner)
    for (const h of (Array.isArray(doc.homes) ? doc.homes : [])) {
      if (retired && h?.built === false && h.kind !== 'castle' && !h.ownerRequestedBuild && !h.ownerBuildRetryAt) continue
      if (homeOf(h)) homes.push(h)
      else if (strict) throw new Error('unreadable home estate')
    }
  }
  return strict ? { homes, castles, farms } : { homes, castles }
}
// A repeat broadcast can recruit helpers to a tower started before
// fleet shelving. Only a single matching active project is unambiguous.
function soloLighthouse(bot, version) {
  // Legacy personal towers were only supported in the overworld and
  // have no dimension field. Never copy their coordinates elsewhere.
  if (!['overworld', 'minecraft:overworld'].includes(bot.game?.dimension)) return null
  const dir = path.dirname(fileFor(process.env, bot.username))
  const world = worldKey(bot)
  let found
  for (const name of fleet.roster()) {
    let doc
    try { doc = readDoc(path.join(dir, safeName(name) + '.json')) } catch (e) {
      if (e.code === 'ENOENT') continue
      throw e
    }
    if (!world || doc.world !== world || doc.v !== VERSION) continue
    const c = castleOf(doc.castle)
    if (!c || c.blueprintVersion !== version || c.phase === 'complete' || c.parked) continue
    if (found) throw new Error('multiple active towers')
    found = { site: c.site, rot: c.rot, blueprintVersion: version, resumePhase: c.phase }
  }
  return found
}

// Read the active project, never the shelved residence. Missing or
// unreadable peer data cannot authorize a second exterior worker.
function towerRelief(bot) {
  try {
    const worker = fleet.roster()[2]
    if (!worker || fleet.role(bot) !== 'member' || fleet.memberIndex(bot) !== 0) return false
    const dir = path.dirname(fileFor(process.env, bot.username))
    const doc = readDoc(path.join(dir, safeName(worker) + '.json'))
    const active = doc?.fleetCastle
    return !!(doc?.v === VERSION && doc.world && doc.world === worldKey(bot) && active?.fleetId &&
      !require('./castle').isLighthouse(active.blueprintVersion) && fleet.isCurrent(bot, active))
  } catch (_) { return false }
}

function refreshKnownCastles(bot, ctx, now, env) {
  try {
    const t = typeof now === 'number' ? now : Date.now()
    if (!ctx || t - peerAt < SAVE_MIN_MS) return
    peerAt = t
    const e = env || process.env
    const peer = typeof e.BOT_CASTLE_PEER === 'string' && e.BOT_CASTLE_PEER ? `${safeName(e.BOT_CASTLE_PEER)}.json` : ''
    const own = fileFor(e, bot && bot.username)
    const dir = path.dirname(own)
    const world = worldKey(bot)
    const known = [ctx.castle, ctx.castleShelf].filter((c) => c && c.site)
    let pc = null
    let names = []
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort() } catch (_) { names = [] }
    for (const n of names) {
      const f = path.join(dir, n)
      if (f === own) continue
      let c = null
      try {
        const doc = readDoc(f)
        if (doc && doc.v === VERSION && world && doc.world === world) {
          c = castleOf(doc.castleShelf) || castleOf(doc.castle) // h0lo.74: the shelved castle stays the peer residence
          // A shelved residence remains the night home, but helpers still
          // need the active tower's apron when selecting ordinary tidy walks.
          const active = doc.fleetCastle
          if (active && (!c || require('./castle').isLighthouse(active.blueprintVersion)) && fleet.status(bot, active) === 'current') {
            const project = localFleetCastle(active)
            if (!c) c = project
            else if (project?.phase === 'complete') known.push(project)
          }
        }
      } catch (_) { c = null }
      if (!c || c.phase !== 'complete' || !(c.blueprintVersion >= 2)) continue
      known.push(c)
      if (n === peer) pc = c
    }
    ctx.knownCastles = known
    ctx.peerCastle = pc
  } catch (_) { /* peers best-effort */ }
}

module.exports = { towerRelief, soloLighthouse, save, restore, hasFlat, saveThrottled, refreshKnownCastles, fileFor, worldKey, SAVE_MIN_MS, VISITED_MAX, HOMES_MAX, CHESTS_MAX, chestSpotsOf }
module.exports.castleOf = castleOf
module.exports.personalSites = personalSites
module.exports.syncFleetCastle = syncFleetCastle
