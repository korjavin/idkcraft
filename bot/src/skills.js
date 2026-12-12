'use strict'

// Generated-skill runtime (idkcraft-vf8e.2). A skill is one file
// bot/skills/<name>.js (promoted, ships in the image) or SKILLS_DIR/<name>.js
// (rig, unpromoted), plugged into the same tables as a hand primitive:
// kind 'recover' -> RECOVER_MENU/RECOVER_ORDER/RECOVER_CRITERIA, kind
// 'step' -> goal MENU/STEP_ORDER/STEP_CRITERIA + BEHAVIOURS. Off unless
// BOT_SKILLS=1: the ticker never calls load(), the tables stay
// byte-identical. Contract and header: bot/skills/README.md.
//
// Sandbox: one node:vm context per skill, own realm, no require/process/
// timers/console, eval and Function off (codeGeneration), microtasks drained
// inside each call's timeout. The only door out is the frozen `bot` facade,
// built inside the context around ONE host bridge that takes and returns
// JSON strings — no host object, function or error ever crosses, so the
// classic `x.constructor.constructor('return process')` escape has nothing
// to climb. Every act goes through the hand guards: dig = denyReason
// (protectedReason + selftrap rules), digIn = recover.digInRun (the whole
// hand dig-in maneuver: spot walk, veto-steered descent, cap — every dig
// and the cap vetted inside, no denyReason loosening), place = the castle
// yard/apron refusal and never against a GUI block, use = a ray-visible
// face into the checked cell (never where the server ray lands unchecked),
// goto = body.js movementsFor on the live Movements (never a new one). No
// toss/drop, no chat. craft = one craftany tick per call (the hand
// plan/walk/table/gear path on per-episode run state over the shared body
// goals), withdraw = one stockpile chest window (the castlefetch draw
// call); neither adds inventory logic in the sandbox, both respect the
// bank keeps and the protection rules by routing through the hand code.
// digIn takes no skill-controlled args and advances one tick per call on
// per-episode state; while it (or craft/withdraw) runs the firing acts
// (dig/place/use/equip/craft/withdraw) answer 'busy', a replaced episode's
// leftover busy releases on its first act, and a terminal tick cancels its
// dig and drops its walk goal like any hand primitive's.
// ponytail: node:vm is a guard rail for our own generated code, not a
// boundary against hostile code; promotion (vf8e.4) keeps revmux review.
// Known ceiling: no heap cap — a skill allocating GBs inside its 50 ms can
// OOM the process (container restart); isolated-vm's memoryLimit is the
// upgrade if skills ever come from outside our own pipeline.

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { types } = require('node:util')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const metrics = require('./metrics')
const castle = require('./castle')
const body = require('./body')
const { botPos, denyReason, logDeny, isInteractRef, issueGoal, clearGoal } = require('./behaviours/util')
const { stepDone, stepFailed, failReason, stepGen } = require('./step')
const useBucket = require('./behaviours/use-bucket')

const PROMOTED_DIR = path.join(__dirname, '..', 'skills')
const CALL_MS = 50 // vm timeout per feasible/run call
// Per-episode tick budget (1 Hz ticks): a recover episode is ~a minute of
// hand primitives; a step leg may walk for minutes.
// ponytail: fixed per kind, a header field if a skill ever needs its own.
const TICK_BUDGET = { recover: 60, step: 600 }
const NAME_RE = /^[a-z][a-z0-9_]{1,39}$/
const REASON_RE = /^failed:[a-z0-9-]{1,40}$/
const KINDS = new Set(['recover', 'step'])
const BODIES = new Set(['any', 'mineflayer', 'baritone'])
const CONTROLS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'])
const FACADE_OPS = ['pos', 'blockAt', 'findBlocks', 'inventory', 'count', 'health', 'food', 'time', 'entities', 'drops', 'status',
  'dig', 'digIn', 'place', 'use', 'goto', 'stop', 'control', 'lookAt', 'equip', 'craft', 'withdraw']

// Standing eye height for the server use-raycast (waterup.js EYE_HEIGHT).
const EYE_HEIGHT = 1.62
const USE_REACH = 4.5

function eyePos(bot) {
  const p = botPos(bot)
  if (!p) return null
  return { x: p.x, y: p.y + EYE_HEIGHT, z: p.z }
}

// First solid cell along the eye->aim ray (waterup.js rayFace: a voxel walk
// over bot.blockAt, no world-raycast API dependency). Water is transparent,
// unknown cells read clear. `through` (a {x,y,z} cell) stops the walk with
// null on entry: the ray reached the checked cell. Returns { x, y, z, face }
// of entry, or null when the ray reaches the aim inside air.
function rayWalk(bot, eye, aim, through) {
  const dir = { x: aim.x - eye.x, y: aim.y - eye.y, z: aim.z - eye.z }
  const len = Math.hypot(dir.x, dir.y, dir.z)
  if (len < 1e-6) return null
  const dx = dir.x / len
  const dy = dir.y / len
  const dz = dir.z / len
  let cx = Math.floor(eye.x)
  let cy = Math.floor(eye.y)
  let cz = Math.floor(eye.z)
  const stepX = dx > 0 ? 1 : -1
  const stepY = dy > 0 ? 1 : -1
  const stepZ = dz > 0 ? 1 : -1
  const tDX = dx !== 0 ? Math.abs(1 / dx) : Infinity
  const tDY = dy !== 0 ? Math.abs(1 / dy) : Infinity
  const tDZ = dz !== 0 ? Math.abs(1 / dz) : Infinity
  let tMX = dx !== 0 ? (stepX > 0 ? cx + 1 - eye.x : eye.x - cx) * tDX : Infinity
  let tMY = dy !== 0 ? (stepY > 0 ? cy + 1 - eye.y : eye.y - cy) * tDY : Infinity
  let tMZ = dz !== 0 ? (stepZ > 0 ? cz + 1 - eye.z : eye.z - cz) * tDZ : Infinity
  for (let i = 0; i < 64; i++) {
    let t = Infinity
    let face = [0, 0, 0]
    if (tMX <= tMY && tMX <= tMZ) { cx += stepX; t = tMX; tMX += tDX; face = [-stepX, 0, 0] }
    else if (tMY <= tMZ) { cy += stepY; t = tMY; tMY += tDY; face = [0, -stepY, 0] }
    else { cz += stepZ; t = tMZ; tMZ += tDZ; face = [0, 0, -stepZ] }
    if (t > len + 1e-4) return null
    if (through && cx === through.x && cy === through.y && cz === through.z) return null
    let b = null
    try { b = bot.blockAt(new Vec3(cx, cy, cz)) } catch (_) { b = null }
    if (solid(b)) return { x: cx, y: cy, z: cz, face }
  }
  return null
}

// The aimed face pours only when the server ray would first-hit it
// (waterup.js faceVisible): the eye->face-center ray must enter the ref
// through that exact face, inside use reach. A backface or a
// neighbour-occluded face sends the water to a cell the skill never
// checked — or into an occupied cell, which eats the bucket. The aim sits
// exactly on the face plane, so the walk runs half a block past it: without
// the overshoot the ref entry lands at t == len and float noise reads it as
// past the end.
function faceVisible(bot, eye, ref, face) {
  const aim = { x: ref.x + 0.5 + face[0] * 0.5, y: ref.y + 0.5 + face[1] * 0.5, z: ref.z + 0.5 + face[2] * 0.5 }
  if (Math.hypot(aim.x - eye.x, aim.y - eye.y, aim.z - eye.z) > USE_REACH) return false
  const len = Math.hypot(aim.x - eye.x, aim.y - eye.y, aim.z - eye.z) || 1
  const past = {
    x: aim.x + (aim.x - eye.x) / len * 0.5,
    y: aim.y + (aim.y - eye.y) / len * 0.5,
    z: aim.z + (aim.z - eye.z) / len * 0.5,
  }
  const hit = rayWalk(bot, eye, past, null)
  return !!hit
    && hit.x === ref.x && hit.y === ref.y && hit.z === ref.z
    && hit.face[0] === face[0] && hit.face[1] === face[1] && hit.face[2] === face[2]
}

const USE_FACES = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]

// Solid neighbours of dest with a front face into dest, squarest first
// (waterup.js faceRefs: a backface normal points away from the eye and can
// never pour). ref.position is the host Block position, never skill input.
function pourFaces(bot, dest, eye) {
  const out = []
  for (const face of USE_FACES) {
    let ref = null
    try { ref = bot.blockAt(new Vec3(dest.x - face[0], dest.y - face[1], dest.z - face[2])) } catch (_) { ref = null }
    if (!solid(ref) || !ref.position) continue
    const rp = { x: ref.position.x, y: ref.position.y, z: ref.position.z }
    const aim = { x: rp.x + 0.5 + face[0] * 0.5, y: rp.y + 0.5 + face[1] * 0.5, z: rp.z + 0.5 + face[2] * 0.5 }
    const toEye = { x: eye.x - aim.x, y: eye.y - aim.y, z: eye.z - aim.z }
    const len = Math.hypot(toEye.x, toEye.y, toEye.z) || 1
    const cos = (face[0] * toEye.x + face[1] * toEye.y + face[2] * toEye.z) / len
    if (cos <= 0) continue
    out.push({ ref: rp, face, cos })
  }
  out.sort((a, b) => b.cos - a.cos)
  return out
}

function enabled(env) {
  const raw = String((env && env.BOT_SKILLS) || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

// Header: the first block comment, `/* skill {json} */`.
function parseHeader(text) {
  const m = /^\s*\/\*\s*skill\s*(\{[\s\S]*?\})\s*\*\//.exec(text)
  if (!m) throw new Error('no header')
  const meta = JSON.parse(m[1])
  if (!meta || typeof meta !== 'object') throw new Error('bad header')
  if (typeof meta.name !== 'string' || !NAME_RE.test(meta.name)) throw new Error('bad name')
  if (typeof meta.description !== 'string' || !meta.description.trim()) throw new Error('no description')
  if (!KINDS.has(meta.kind)) throw new Error('bad kind')
  if (meta.body === undefined) meta.body = 'any'
  if (!BODIES.has(meta.body)) throw new Error('bad body')
  return meta
}

function num(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('bad number')
  return v
}

function short(e) {
  return String((e && e.message) || e).slice(0, 80)
}

// Numeric block ids for a name list, or null without a usable registry
// (unit fakes carry none — they keep the closure matcher). Lets the
// bridge scan raw state ids instead of building a Block per cell.
function blockIds(bot, names) {
  try {
    const byName = bot && bot.registry && bot.registry.blocksByName
    if (!byName) return null
    const ids = []
    for (const n of names) {
      const e = byName[String(n)]
      if (e && typeof e.id === 'number' && ids.indexOf(e.id) < 0) ids.push(e.id)
    }
    return ids
  } catch (_) { return null }
}

function cellAt(bot, x, y, z) {
  return bot.blockAt(new Vec3(Math.floor(num(x)), Math.floor(num(y)), Math.floor(num(z))))
}

function solid(b) {
  return !!b && b.boundingBox === 'block'
}

// One in-flight async act per skill, across episodes (the yvi rule: never
// two placements). `live()` throws once the episode lost the body (step
// replaced, recovery over, terminal tick): an act never lands after that.
function fire(c, kind, fn) {
  const act = c.act
  // krup: a replaced episode has no terminal tick, so a maneuver busy it
  // inherits must not wedge it: the flag belongs to a dead episode when
  // this one never started a maneuver of its own (hs is per-episode).
  if (act.busy === 'digIn' && !c.hs.digInSt) act.busy = null
  if (act.busy === 'craft' && !c.hs.craft) act.busy = null // vf8e.12 core-1: a replaced episode's run never ends
  if (act.busy) return 'busy'
  act.busy = kind
  c.hs.err = null
  const live = () => { if (!c.alive()) throw new Error('episode over') }
  Promise.resolve().then(() => fn(live)).catch((e) => { c.hs.err = `${kind}: ${short(e)}` }).finally(() => { act.busy = null })
  return 'started'
}

// A gear op a previous episode launched failed between ticks (revmux
// 02-after-fix minor): the current episode never started a run, so
// craft()'s entry guard cannot see it — but the skill still held controls
// and walk goals, and the auto-ban never counted it. Count it and release
// here; the status itself still flows to decide()/recover as before.
// Skipped when the current episode holds a live run (craft() consumes it),
// when nothing of ours is in flight, and on a clean status.
function prevEpisodeGearFail(c, name, kind) {
  try {
    const s = c.ctx.stepStatus
    if (!failReason(s)?.startsWith('gear-')) return
    if (c.hs.craft && c.hs.craft.any) return
    if (!c.act.craftLive) return
    c.act.craftLive = false
    if (c.act.busy === 'craft') c.act.busy = null
    releaseControls(c.bot)
    const k = c.ctx.lastGoalKey
    if (typeof k === 'string' && (k.startsWith('skill:') || k === 'dig-in-walk' || k.startsWith('craftany-table:'))) {
      try { clearGoal(c.bot, c.ctx) } catch (_) { /* best-effort */ }
    }
    try { metrics.skillRuns.inc({ skill: name, outcome: 'failed' }) } catch (_) { /* metric best-effort */ }
    try { console.log(`skill gear-fail consumed skill=${name} kind=${kind} status=${s}`) } catch (_) { /* log best-effort */ }
    noteOutcome(name, 'failed:denied-craft-failed')
  } catch (_) { /* cleanup best-effort */ }
}

const PLACE_REFS = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]

// One entity's dropped-stack name, both bodies: v1 reads mineflayer's
// getDroppedItem(), v2 reads the folded item field the bridge carries
// from the mod's entities.list (idkcraft-poyd). Null for anything that is
// not a named drop.
function dropName(e) {
  try {
    const d = e.getDroppedItem && e.getDroppedItem()
    if (d && typeof d.name === 'string') return d.name
  } catch (_) { /* unreadable drop reads null */ }
  return (e && typeof e.item === 'string' && e.item) ? e.item : null
}

// Seams for unit tests (craftany needs a recipe registry, stockpile a
// chest window); production reads the real modules lazily, the
// castlefetch deps shape.
const deps = {
  craftItem: (...a) => require('./behaviours/craftany')(...a),
  withdraw: (...a) => require('./behaviours/stockpile').withdrawAnyFromChest(...a),
}

// Host side of the bridge: op name + plain args -> plain JSON value.
const OPS = {
  pos(c) {
    const p = botPos(c.bot)
    return p ? { x: p.x, y: p.y, z: p.z, onGround: !!(c.bot.entity && c.bot.entity.onGround) } : null
  },
  blockAt(c, x, y, z) {
    const b = cellAt(c.bot, x, y, z)
    return b ? { name: b.name, solid: solid(b), x: b.position.x, y: b.position.y, z: b.position.z } : null
  },
  // idkcraft-nn2s: names resolve to numeric ids when the body has a
  // registry, so the bridge scans raw state ids (no Block per cell) —
  // the first full-sphere scan on a cold keeper blew the 50 ms per-call
  // budget as a name closure. Registry-less fakes keep the closure.
  findBlocks(c, names, maxDistance = 16, count = 16) {
    if (!Array.isArray(names) || names.length > 64) throw new Error('names must be an array of <=64')
    const ids = blockIds(c.bot, names)
    const matching = ids || ((b) => !!b && new Set(names.map(String)).has(b.name))
    const found = c.bot.findBlocks({ matching, maxDistance: Math.min(num(maxDistance), 32), count: Math.min(num(count), 64) }) || []
    return found.map((p) => ({ x: p.x, y: p.y, z: p.z }))
  },
  inventory(c) {
    const out = {}
    for (const it of c.bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count
    return out
  },
  count(c, name) {
    let n = 0
    for (const it of c.bot.inventory.items()) if (it.name === name) n += it.count
    return n
  },
  health: (c) => c.bot.health,
  food: (c) => c.bot.food,
  time: (c) => (c.bot.time ? c.bot.time.timeOfDay : null),
  entities(c, radius = 16) {
    const p = botPos(c.bot)
    if (!p) return []
    const r = Math.min(num(radius), 32)
    const out = []
    for (const e of Object.values(c.bot.entities || {})) {
      if (!e || e === c.bot.entity || !e.position) continue
      if (Math.hypot(e.position.x - p.x, e.position.y - p.y, e.position.z - p.z) > r) continue
      // vf8e.17: the dropped-item registry name (mineflayer
      // entity.getDroppedItem()), so a skill can walk to sapling drops
      // rather than every drop; null for every other entity.
      let item = null
      try {
        const d = e.getDroppedItem && e.getDroppedItem()
        if (d && typeof d.name === 'string') item = d.name
      } catch (_) { /* unreadable drop reads null */ }
      out.push({ name: e.name || null, type: e.type || null, username: e.username || null, item, x: e.position.x, y: e.position.y, z: e.position.z })
      if (out.length >= 32) break
    }
    return out
  },
  // idkcraft-poyd: the cheap per-tick drop watch for gather skills. A
  // skill that scans entities() twice a tick (players, then drops) pays
  // two full-fold scans inside its 50 ms; drops() scans once per tick —
  // the first call rebuilds the rows from the folded entities (refreshed
  // by the body's own poll, never an RPC here) and caches them on the
  // episode, later calls this tick only filter. Read-only: digging and
  // placing still go through the denyReason guards, unchanged.
  drops(c, item, radius = 16) {
    let want = null
    if (item !== undefined && item !== null) {
      const names = Array.isArray(item) ? item : [item]
      if (names.length > 64) throw new Error('names must be an array of <=64')
      want = new Set(names.map(String))
    }
    const r = Math.min(num(radius), 32)
    const p = botPos(c.bot)
    if (!p) return []
    const hs = c.hs || {}
    let rows = hs.dropRows
    if (!Array.isArray(rows) || hs.dropTick !== c.tickNo) {
      rows = []
      for (const e of Object.values(c.bot.entities || {})) {
        if (!e || e === c.bot.entity || !e.position) continue
        const name = dropName(e)
        if (!name) continue
        rows.push({ item: name, x: e.position.x, y: e.position.y, z: e.position.z })
      }
      hs.dropTick = c.tickNo
      hs.dropRows = rows
    }
    const out = []
    for (const d of rows) {
      if (want && !want.has(d.item)) continue
      if (Math.hypot(d.x - p.x, d.y - p.y, d.z - p.z) > r) continue
      out.push(d)
      if (out.length >= 32) break
    }
    return out
  },
  status(c) {
    let moving = false
    try { moving = !!(c.bot.pathfinder && c.bot.pathfinder.isMoving()) } catch (_) { moving = false }
    return { busy: c.act.busy, err: c.hs.err, path: c.ctx.lastPathStatus || null, moving }
  },
  dig(c, x, y, z) {
    const b = cellAt(c.bot, x, y, z)
    if (!b) return 'denied:unloaded'
    if (!solid(b)) return 'denied:air'
    const why = denyReason(c.bot, b, c.ctx)
    if (why) { logDeny(b, why); return `denied:${why}` }
    return fire(c, 'dig', (live) => { live(); return c.bot.dig(b) })
  },
  // Dig-in (krup): the hand dig-in maneuver for generated shelter skills,
  // driven one tick per call. dig() goes through denyReason, whose
  // below-feet self-trap rule refuses digging down once the bot is walled
  // in — the core dig-in move — so the night-dig-in skill could never dig
  // down, and a per-cell veto-guarded dig proved insufficient on the rig
  // (6/6 RED: the model descended but never composed spot-find + cap in
  // budget). digIn() instead advances recover.digInRun on a per-episode
  // state: walk to the nearest hand-dig column (the hand's stone stance),
  // veto-steered descent, fall-in, cap from dug dirt. denyReason stays
  // untouched for generated code; every dig and the cap runs the hand
  // vetoes (digInVeto incl. protectedReason) inside digInRun. No coords, no
  // skill-controlled values anywhere near a block. Call it every tick until
  // it answers 'done' (pitted and capped), then hold still till dawn.
  // 'started' = maneuver running (call again next tick); any other act
  // while it runs answers 'busy' (the yvi rule: never two placements).
  digIn(c) {
    // No stale-busy release here: entry with busy === 'digIn' proceeds
    // either way (the release lives in fire(), where a foreign busy
    // would wedge the episode).
    if (c.act.busy === 'craft' && !c.hs.craft) c.act.busy = null // vf8e.12 core-1: a replaced episode's run
    if (c.act.busy && c.act.busy !== 'digIn') return 'busy'
    let out
    try {
      const st = c.hs.digInSt || (c.hs.digInSt = {})
      // vf8e.21: the maneuver's cap leg (equip -> place, unabortable)
      // carries the episode liveness with it — a dead episode never lands
      // its cap (the fire() live() shape).
      out = require('./behaviours/recover').digInRun(c.bot, c.ctx || {}, st, c.alive)
    } catch (_) { out = 'failed:maneuver-error' }
    if (out === 'running') { c.act.busy = 'digIn'; return 'started' }
    c.act.busy = null
    if (out === 'done') return 'done'
    return `denied:dig-in-${typeof out === 'string' && out.startsWith('failed:') ? out.slice(7) : 'maneuver-error'}`
  },
  // Place `item` INTO cell x,y,z against any solid neighbour.
  place(c, x, y, z, item) {
    const cell = { x: Math.floor(num(x)), y: Math.floor(num(y)), z: Math.floor(num(z)) }
    if (solid(cellAt(c.bot, cell.x, cell.y, cell.z))) return 'denied:occupied'
    if ((c.ctx.castle && castle.yardRing(c.ctx.castle, cell)) || castle.inCastleApron(c.ctx, cell)) return 'denied:place-protected'
    const stack = c.bot.inventory.items().find((it) => it.name === item)
    if (!stack) return 'denied:no-item'
    for (const [dx, dy, dz] of PLACE_REFS) {
      const ref = cellAt(c.bot, cell.x + dx, cell.y + dy, cell.z + dz)
      if (!solid(ref) || isInteractRef(ref.name)) continue
      const face = new Vec3(-dx, -dy, -dz)
      return fire(c, 'place', async (live) => {
        live()
        await c.bot.equip(stack, 'hand')
        live()
        await c.bot.placeBlock(ref, face)
      })
    }
    return 'denied:no-reference'
  },
  // Idempotent (3nt.19): setGoal resets the path, so the same target with a
  // live goal is not re-issued; the skill: key lets stopOnce and the hand
  // steps' key dedupe see the skill's goal (issueGoal, like every walker).
  goto(c, x, y, z, range = 1) {
    const r = Math.max(0, num(range))
    // The cell, like GoalNear (floors): a float target (pos()/entities()) keeps one key (revmux 03).
    x = Math.floor(num(x)); y = Math.floor(num(y)); z = Math.floor(num(z))
    const key = `skill:${c.name}:${x},${y},${z},${r}`
    // Own goal object, per episode: a raw-setGoal walker (castle, build)
    // may have replaced it under a stale key (revmux 02).
    if (c.hs.goalKey === key && c.bot.pathfinder.goal === c.hs.goal) return 'moving'
    body.movementsFor((c.ctx.body && c.ctx.body.owner) || 'idle', c.bot, c.ctx)
    const g = new goals.GoalNear(x, y, z, r)
    issueGoal(c.bot, c.ctx, g, key, false)
    c.hs.goal = g
    c.hs.goalKey = key
    return 'started'
  },
  stop(c) {
    try { clearGoal(c.bot, c.ctx) } catch (_) { /* best-effort */ }
    releaseControls(c.bot)
    return 'ok'
  },
  control(c, name, on) {
    if (!CONTROLS.has(name)) throw new Error('bad control')
    c.bot.setControlState(name, !!on)
    return 'ok'
  },
  lookAt(c, x, y, z) {
    Promise.resolve(c.bot.lookAt(new Vec3(num(x), num(y), num(z)), true)).catch(() => { /* look best-effort */ })
    return 'ok'
  },
  // vf8e.3: buckets work only through use_item (lookAt + activateItem, the
  // server raycast — waterup.js); place() cannot pour (spike: 6/6 attempts
  // failed no-water-placed). Bucket-only, in reach, never into the castle
  // yard ring/apron (the place() refusal).
  // krup: the old code aimed at the checked cell's centre but activateItem
  // pours where the SERVER ray lands — a stale aim (the body falls/swims
  // between the check and the activate) or an occluded one lands the water
  // in a cell the skill never checked, or into an occupied cell, which eats
  // the bucket. A pour now aims at a ray-visible solid face INTO the dest
  // (waterup.js faceVisible over the live eye) and re-verifies after the
  // lookAt, refusing instead of pouring unchecked. A scoop refuses when a
  // solid stands between the eye and the target.
  // ponytail: bucket items only; widen the set when a skill needs another use.
  use(c, x, y, z) {
    const cell = { x: Math.floor(num(x)), y: Math.floor(num(y)), z: Math.floor(num(z)) }
    const held = c.bot.heldItem && c.bot.heldItem.name
    if (held !== 'water_bucket' && held !== 'bucket') return 'denied:not-a-bucket'
    const p = botPos(c.bot)
    if (!p || Math.hypot(cell.x + 0.5 - p.x, cell.y + 0.5 - (p.y + EYE_HEIGHT), cell.z + 0.5 - p.z) > USE_REACH) return 'denied:out-of-reach'
    if ((c.ctx.castle && castle.yardRing(c.ctx.castle, cell)) || castle.inCastleApron(c.ctx, cell)) return 'denied:use-protected'
    const eye = eyePos(c.bot)
    if (!eye) return 'denied:no-pos'
    if (held === 'water_bucket') {
      const picked = pourFaces(c.bot, cell, eye).find((f) => faceVisible(c.bot, eye, f.ref, f.face))
      if (!picked) return 'denied:no-face'
      const aim = new Vec3(
        picked.ref.x + 0.5 + picked.face[0] * 0.5,
        picked.ref.y + 0.5 + picked.face[1] * 0.5,
        picked.ref.z + 0.5 + picked.face[2] * 0.5)
      return fire(c, 'use', async (live) => {
        live()
        await c.bot.lookAt(aim, true)
        live()
        const eye2 = eyePos(c.bot)
        if (!eye2 || !faceVisible(c.bot, eye2, picked.ref, picked.face)) throw new Error('ray-miss')
        useBucket(c.bot, held, undefined, () => {
          const water = require('./behaviours/temporary-water')
          return c.alive() && water.aimedAt(c.bot, aim) && water.beginPour(c.bot, c.ctx, cell, c)
        })
      })
    }
    if (rayWalk(c.bot, eye, { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, cell)) return 'denied:ray-miss'
    return fire(c, 'use', async (live) => {
      live()
      const aim = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5)
      await c.bot.lookAt(aim, true)
      live()
      useBucket(c.bot, held, cell, () => {
        const water = require('./behaviours/temporary-water')
        return c.alive() && water.canScoop(c.bot, cell) && water.aimedAt(c.bot, aim)
      })
    })
  },
  equip(c, item, dest = 'hand') {
    if (dest !== 'hand' && dest !== 'off-hand') throw new Error('bad dest')
    const stack = c.bot.inventory.items().find((it) => it.name === item)
    if (!stack) return 'denied:no-item'
    return fire(c, 'equip', (live) => { live(); return c.bot.equip(stack, dest) })
  },
  // Craft (vf8e.12): one craftany tick per call. The plan, the table
  // walk/place and the gear ops all run inside the existing craftItem, so
  // no recipe or inventory logic lives in the sandbox. Per-episode run
  // state: the hand run slot (ctx.craftany) is swapped for the episode's
  // own and restored before returning, while the shared body state (walk
  // goals, gearInFlight, stepStatus) stays on the real ctx. 'started'
  // while the run advances, 'done' once the product lands,
  // 'denied:no-table' when no table is reachable, 'denied:table-unreachable'
  // when the table walk gives up, 'denied:no-mats' when the pack is short,
  // 'denied:craft-failed' when the recipe or the gear op fails (a failed
  // gear op is consumed here, so the episode still ends terminal). While it runs every other firing act
  // answers 'busy' — call craft() every tick and nothing else until it
  // ends, the digIn shape. Bank keeps: a _planks target past the wood
  // ceiling at open (packroom PLANK_KEEP, the craft.js conversion gate)
  // is refused, never burned; a run that crosses it mid-run still ends
  // done. The table placement runs the hand path, so
  // the protected-block rules hold without a sandbox copy.
  craft(c, item, n = 1) {
    if (typeof item !== 'string' || !item) throw new Error('bad item')
    n = Math.floor(num(n))
    if (!(n >= 1 && n <= 64)) throw new Error('bad count')
    if (c.act.busy === 'digIn' && !c.hs.digInSt) c.act.busy = null // verifier major 2: fire()'s release, mirrored (craft never goes through fire)
    if (c.act.busy && c.act.busy !== 'craft') return 'busy'
    // A gear op this episode launched failed between ticks (failed:gear-*
    // on the shared status): consume it here so the episode ends through
    // the terminal path (ban counting, control release) instead of ending
    // the whole step from outside (core-4). A previous episode's failure
    // is the wrapper's (prevEpisodeGearFail): without a live run of our
    // own the status is not ours to null. The first call defers to
    // craftItem's own stale-snapshot, like the hand open.
    let liveRun = false
    let failedGear = false
    try {
      liveRun = !!(c.hs.craft && c.hs.craft.any)
      failedGear = !!failReason(c.ctx.stepStatus)?.startsWith('gear-')
    } catch (_) { liveRun = false; failedGear = false }
    if (!liveRun && !failedGear) c.act.craftLive = false // the old run ended clean: nothing of ours can still fail
    if (liveRun && failedGear) {
      c.ctx.stepStatus = null
      c.act.busy = null
      c.act.craftLive = false
      c.hs.craft.any = null
      return 'denied:craft-failed'
    }
    const key = `${item}x${n}`
    if (!c.hs.craft || c.hs.craft.key !== key) {
      // Gate once, at open (verifier minor 1): a multi-tick run that lands
      // past the ceiling finishes 'done' instead of misreporting capped.
      try {
        if (item.endsWith('_planks') && require('./behaviours/packroom').woodCapped(c.bot, c.ctx)) return 'denied:wood-capped'
      } catch (_) { /* unreadable inventory reads empty: craft anyway */ }
      c.hs.craft = { key, any: null }
    }
    const ep = c.hs.craft
    const ctx = c.ctx
    const keep = ctx.craftany
    ctx.craftany = ep.any || null
    let out
    try {
      out = deps.craftItem(c.bot, ctx, item, n)
    } catch (_) {
      out = { done: false, line: 'craft threw' }
    } finally {
      ep.any = ctx.craftany
      ctx.craftany = keep
    }
    if (out === 'running') { c.act.busy = 'craft'; c.act.craftLive = true; return 'started' }
    c.act.busy = null
    c.act.craftLive = false
    ep.any = null
    if (out && out.done) return 'done'
    if (out?.fail === 'table-unreachable') return 'denied:table-unreachable'
    if (out?.fail === 'no-table') return 'denied:no-table'
    if (out?.fail === 'missing') return 'denied:no-mats'
    const line = (out && typeof out.line === 'string' && out.line) || ''
    if (/can't reach/i.test(line)) return 'denied:table-unreachable'
    if (/crafting table/i.test(line)) return 'denied:no-table'
    if (/no recipe/i.test(line) || /crafting failed/i.test(line)) return 'denied:craft-failed'
    if (/can't make/i.test(line)) return 'denied:no-mats'
    return 'denied:craft-failed'
  },
  // Withdraw (vf8e.12): one chest window through stockpile's
  // withdrawAnyFromChest — the same call castlefetch draws its bank
  // batches with — so no window or inventory logic lives in the sandbox.
  // withdraw(chest, item, n): chest is an {x,y,z} cell (or x, y, z, item,
  // n). The cell must be a chest block in open reach (INTERACT_REACH):
  // walk there with goto() first. Bank keeps (across woods, the surplusWood
  // shape): planks past PLANK_KEEP and logs past LOG_KEEP are refused, so
  // a skill never overfills the pack the stockpile just banked down. No dig runs — the protection rules
  // are untouched by construction. One async window under fire():
  // 'started', then 'busy' while open (poll status()); an empty or gone
  // chest lands in status().err. Count the pack before/after for the got.
  withdraw(c, ...a) {
    let x, y, z, item, n
    if (a.length > 0 && a[0] && typeof a[0] === 'object') {
      x = a[0].x; y = a[0].y; z = a[0].z; item = a[1]; n = a[2]
    } else {
      x = a[0]; y = a[1]; z = a[2]; item = a[3]; n = a[4]
    }
    x = Math.floor(num(x)); y = Math.floor(num(y)); z = Math.floor(num(z))
    if (typeof item !== 'string' || !item) throw new Error('bad item')
    n = n === undefined ? 1 : Math.floor(num(n))
    if (!(n >= 1 && n <= 64)) throw new Error('bad count')
    const packroom = require('./behaviours/packroom')
    let room = n
    try {
      // The ceiling binds on a built home only (the woodCapped shape):
      // pre-house the budget needs every plank packed. Cross-wood
      // ceilings (the surplusWood shape): every _planks stack counts
      // against the one PLANK_KEEP, every _log against the one LOG_KEEP.
      const built = !!(c.ctx && c.ctx.home && c.ctx.home.built)
      const planks = item.endsWith('_planks')
      const logs = !planks && item.endsWith('_log')
      let pack = 0
      for (const it of c.bot.inventory.items()) {
        if (!it || typeof it.name !== 'string') continue
        if (planks && it.name.endsWith('_planks')) pack += it.count || 0
        else if (logs && it.name.endsWith('_log')) pack += it.count || 0
      }
      if (built && planks) room = Math.min(n, packroom.PLANK_KEEP - pack)
      else if (built && logs) room = Math.min(n, packroom.LOG_KEEP - pack)
    } catch (_) { room = n }
    if (room <= 0) return 'denied:bank-keep'
    const at = new Vec3(x, y, z)
    let block = null
    try { block = c.bot.blockAt(at) } catch (_) { block = null }
    if (!block) return 'denied:unloaded'
    if (block.name !== 'chest') return 'denied:not-a-chest'
    const p = botPos(c.bot)
    if (!p || Math.hypot(p.x - (x + 0.5), p.y - (y + 0.5), p.z - (z + 0.5)) > packroom.INTERACT_REACH) return 'denied:out-of-reach'
    return fire(c, 'withdraw', async (live) => {
      live()
      const r = await deps.withdraw(c.bot, c.ctx, [item], room, at)
      if (!r || !(r.got > 0)) throw new Error('empty-or-gone')
    })
  },
}

function releaseControls(bot) {
  for (const n of CONTROLS) {
    try { bot.setControlState(n, false) } catch (_) { /* best-effort */ }
  }
}

// Built INSIDE the context: `host` lives only in this closure.
const PRELUDE = `(function (host, ops) {
  'use strict'
  const P = JSON.parse, S = JSON.stringify
  const f = {}
  for (const op of ops) {
    f[op] = (...a) => {
      const r = P(host(op, S(a)))
      if (r.err) throw new Error(op + ': ' + r.err)
      return r.v
    }
  }
  globalThis.bot = Object.freeze(f)
})`

// Body -> script source whose completion value is always a primitive.
function guarded(body) {
  return `(() => { try { ${body} } catch (e) { let m = '?'; try { m = String(e && e.message).slice(0, 80) } catch (_) {} return '\\0' + m } })()`
}

// A rejected skill-realm promise (async run/feasible, a stray
// Promise.reject) is the skill's problem, not a process crash: swallowed
// here, every other rejection rethrown as Node's default would. Installed
// only when skills load, so the flag-off process is untouched.
const SKILL_PROMISES = new Set()
function skillPromise(p) {
  for (let o = p, i = 0; o && i < 16; i++) {
    if (types.isProxy(o)) return true // host promises are never proxied
    o = Object.getPrototypeOf(o)
    if (SKILL_PROMISES.has(o)) return true
    if (o === Promise.prototype) return false
  }
  return true // no host Promise.prototype on the chain: not ours
}
function onRejection(reason, p) {
  if (skillPromise(p)) { console.log('skill unhandled-rejection swallowed'); return }
  throw reason
}

// The vm watchdog fires on its own clock, a hair before CALL_MS of
// Date.now() under load (probe: 49.3 ms -> elapsed 49), so elapsed wall time
// called a real timeout skill-error (vf8e.14). Classify by the thrown code,
// read without running skill code: no Proxy, own data descriptor only (a
// getter is never invoked).
function timedOut(e) {
  if (!e || typeof e !== 'object' || types.isProxy(e)) return false
  const d = Object.getOwnPropertyDescriptor(e, 'code')
  return !!d && d.value === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
}

function compile(file, text, env) {
  const meta = parseHeader(text)
  const want = env && env.BOT_BODY === 'baritone' ? 'baritone' : 'mineflayer'
  if (meta.body !== 'any' && meta.body !== want) return { meta, skip: `body=${meta.body}` }
  const g = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    name: `skill:${meta.name}`,
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  })
  let cur = null // { bot, ctx, hs, act, alive } while run() runs; feasible() reads facts only
  const act = { busy: null } // per skill, outlives an episode while an act is in flight
  const host = (op, argsJson) => {
    try {
      if (!cur) return '{"err":"inactive"}'
      if (!Object.hasOwn(OPS, op)) return '{"err":"unknown op"}'
      const v = OPS[op](cur, ...JSON.parse(argsJson))
      return JSON.stringify({ v: v === undefined ? null : v })
    } catch (e) {
      return JSON.stringify({ err: short(e) })
    }
  }
  vm.runInContext(PRELUDE, g, { timeout: CALL_MS })(host, FACADE_OPS)
  SKILL_PROMISES.add(vm.runInContext('Promise.prototype', g)) // intrinsic, before skill code
  if (!process.listeners('unhandledRejection').includes(onRejection)) process.on('unhandledRejection', onRejection)
  const script = new vm.Script(text, { filename: file }) // a SyntaxError here is host-realm
  let ok
  try {
    script.runInContext(g, { timeout: CALL_MS })
    ok = vm.runInContext('typeof feasible === "function" && typeof run === "function"', g, { timeout: CALL_MS })
  } catch (e) { // only timedOut() looks at a context-thrown value (getters)
    throw new Error(timedOut(e) ? 'top-level timed out' : 'top-level threw')
  }
  if (ok !== true) throw new Error('feasible/run missing')
  // The host never touches a context object (a skill getter/setter/Proxy
  // would run outside the timeout and wedge the tick, security review 03):
  // input is a literal in the script source, output is the script's
  // completion value, and throws are flattened to a '\0msg' string inside
  // the timed script.
  const runScript = new vm.Script(guarded('const o = run(bot, __st); return typeof o === "string" ? o : null'))
  // Order args (vf8e.17): seeded into a FRESH __st at episode start so
  // run(bot, st) reads st.count/st.by. The init is a JSON literal of
  // validated primitives — no host object is ever read, like every other
  // input (a skill setter on __st still only wedges its own call).
  function resetScriptFor(args) {
    let count = null
    let by = null
    try {
      if (args && typeof args === 'object') {
        if (typeof args.count === 'number' && args.count >= 1 && args.count <= 64) count = Math.floor(args.count)
        // Player names vary by platform (Bedrock tags carry spaces): keep
        // any short string, so an odd name degrades to null, never garbage.
        if (typeof args.by === 'string' && args.by.length >= 1 && args.by.length <= 32) by = args.by
      }
    } catch (_) { count = null; by = null }
    return new vm.Script(guarded(`globalThis.__st = ${JSON.stringify({ count, by })}; return null`))
  }

  // -> { out } | { error: 'skill-timeout' | 'skill-error', msg }
  function call(scr, c) {
    cur = c
    try {
      const out = scr.runInContext(g, { timeout: CALL_MS })
      if (typeof out === 'string' && out[0] === '\0') return { error: 'skill-error', msg: out.slice(1) }
      return { out }
    } catch (e) {
      // Only the timeout or a context overflow lands here; timedOut() runs no skill code.
      return timedOut(e) ? { error: 'skill-timeout', msg: `timed out after ${CALL_MS}ms` } : { error: 'skill-error', msg: 'threw' }
    } finally {
      cur = null
    }
  }

  const sk = {
    meta,
    name: meta.name,
    feasible(facts) {
      let json = '{}'
      try { json = JSON.stringify(facts) || '{}' } catch (_) { json = '{}' }
      // ponytail: one compile per feasible call (facts are a few KB).
      // Strictly `true`: an async feasible (a Promise) is not feasible.
      const r = call(new vm.Script(guarded(`return feasible(JSON.parse(${JSON.stringify(json)})) === true`)), null)
      if (r.error) {
        console.log(`skill feasible-error skill=${meta.name} outcome=${r.error} msg=${JSON.stringify(r.msg)}`)
        return { error: r.error }
      }
      return r.out === true
    },
    // A failing reset (skill setter on __st) only leaves run() its old state.
    reset(args) { call(resetScriptFor(args), null) },
    // One tick: 'running' | 'done' | 'failed:<reason>'. Terminal outcomes
    // count, log and release the controls the skill may hold.
    tick(bot, ctx, st) {
      let out
      if (++st.ticks > TICK_BUDGET[meta.kind]) {
        out = 'failed:skill-timeout'
      } else {
        const alive = () => !st.dead && (!st.alive || st.alive())
        const r = call(runScript, { bot, ctx, hs: st.hs, act, alive, name: meta.name, tickNo: st.ticks })
        if (r.error) {
          out = `failed:${r.error}`
          console.log(`skill error skill=${meta.name} outcome=${r.error} msg=${JSON.stringify(r.msg)}`)
        } else {
          out = r.out
          if (out !== 'running' && out !== 'done' && !(typeof out === 'string' && REASON_RE.test(out))) out = 'failed:skill-error'
        }
        // A previous episode's gear op failed between ticks and this tick
        // stayed running (revmux 02-after-fix minor): the current episode
        // never started a run, so craft()'s entry guard cannot see it — but
        // the skill still held controls and walk goals, and the auto-ban
        // never counted it. Count it and release here; terminal outcomes
        // count through the normal path, so this runs only for 'running'.
        // The status itself still flows to decide()/recover as before.
        if (out === 'running') prevEpisodeGearFail({ bot, ctx, hs: st.hs, act }, meta.name, meta.kind)
      }
      if (out !== 'running') {
        st.dead = true // an act still in flight never lands (fire live())
        act.craftLive = false // the run ended terminal: a later failure is the step's, not the auto-ban's
        // A started dig finishes on mineflayer's timer: cancel ours (codex 03 P2).
        // ponytail: a replaced episode (no terminal tick) keeps its dig, like a hand primitive's.
        // krup: the dig-in maneuver digs through the same bot.dig timer and
        // walks under a dig-in-walk goal: both die with the episode, and its
        // busy unlocks the next episode's acts.
        if (act.busy === 'craft') {
          act.busy = null // the gear op completes into the shared status, where the next craft tick consumes it
        } else if (act.busy === 'dig' || act.busy === 'digIn') {
          // withdraw keeps its busy across the terminal tick and fire()'s
          // finally frees it (core-2, the place/use shape): the chest
          // window may still be open, and a second draw must wait for it.
          try { bot.stopDigging() } catch (_) { /* best-effort */ }
          act.busy = null
        }
        releaseControls(bot)
        // A goal the skill left live dies with it (a stale goal re-wedges: yvi).
        // A craft table walk (craftany-table:*, plus the pack-table path's
        // equip-table:*/equip-castle-table:* from tablespot.js) dies only
        // with an episode that crafted (core-6, verifier major 3): a stale
        // hand key is never ours to clear.
        const craftWalk = !!(st.hs && st.hs.craft) && typeof ctx.lastGoalKey === 'string'
          && (ctx.lastGoalKey.startsWith('craftany-table:') || ctx.lastGoalKey.startsWith('equip-table:') || ctx.lastGoalKey.startsWith('equip-castle-table:'))
        if (typeof ctx.lastGoalKey === 'string' && (ctx.lastGoalKey.startsWith('skill:') || ctx.lastGoalKey === 'dig-in-walk' || craftWalk)) {
          try { clearGoal(bot, ctx) } catch (_) { /* best-effort */ }
        }
        const reason = failReason(out)
        const label = out === 'done' ? 'done' : (reason === 'skill-timeout' || reason === 'skill-error') ? reason : 'failed'
        metrics.skillRuns.inc({ skill: meta.name, outcome: label })
        console.log(`skill run skill=${meta.name} kind=${meta.kind} outcome=${out} ticks=${st.ticks}`)
        noteOutcome(meta.name, out)
      }
      return out
    },
  }
  return { meta, sk }
}

// --- runtime switches (vf8e.4) ---

// Chat `skills off` takes every skill off both menus until restart (like
// `autonomous off`). A skill that ends non-done BAN_FAILS times in this
// process is banned until restart: `skill <name> banned`.
// ponytail: cumulative per process, not per spot; the spot bans stay in recover.js.
const BAN_FAILS = 3
const fails = new Map()
const banned = new Set()
let off = false

function usable(name) {
  return !off && !banned.has(name)
}

function noteOutcome(name, out) {
  if (out === 'done' || banned.has(name)) return
  const n = (fails.get(name) || 0) + 1
  fails.set(name, n)
  if (n >= BAN_FAILS) {
    banned.add(name)
    console.log(`skill ${name} banned fails=${n} last=${out}`)
  }
}

function disable() { off = true }

// Step-kind names from the last load (vf8e.17: llm-orders workSteps/do):
// a loaded name the loader registered into the goal MENU. Recover skills
// never sit there, and a taken name never loads, so no kind table is
// needed — and a force reload re-derives the same list. [] until loaded.
function stepSkills() {
  if (!loaded) return []
  let menu = null
  try { menu = require('./goal').MENU } catch (_) { return [] }
  if (!menu) return []
  return loaded.filter((n) => !!menu[n])
}

// Chat `skills`: 'off' | 'on n=<k> [banned=<a,b>]' | 'not loaded'.
function state() {
  if (!loaded) return 'not loaded'
  if (off) return 'off (until restart)'
  return `on n=${loaded.length}${banned.size ? ` banned=${[...banned].join(',')}` : ''}`
}

// --- registration ---

function skillBanned(ctx, name) {
  const b = ctx && ctx.recovery && ctx.recovery.skillBans
  return !!(b && b[name])
}

function banSkill(ctx, name) {
  const rec = ctx && ctx.recovery
  if (rec) (rec.skillBans || (rec.skillBans = {}))[name] = true
}

function registerRecover(sk, tables) {
  const { recover, BEHAVIOURS } = tables
  const name = sk.name
  // Cross-episode spot memory (vmzq.47/i4wm): RECOVER_BAN_FAILS same-spot
  // fails, or that many flat boxed dones (a false 'done' in a pit), ban it
  // there like a hand shuffle — release() never latches while boxed and
  // relies on these bans to bound the re-fire.
  recover.RECOVER_BANNABLE.add(name)
  recover.RECOVER_SHUFFLE.add(name)
  recover.RECOVER_MENU[name] = {
    // A skill that failed (any reason) is out for the rest of the episode;
    // a throwing/looping feasible bans it too.
    feasible: (facts, ctx) => {
      if (!usable(name) || skillBanned(ctx, name) || recover.recoverBanned(ctx, name)) return false
      const ok = sk.feasible(facts)
      if (ok && ok.error) { banSkill(ctx, name); return false }
      return ok === true
    },
    run: (bot, ctx) => {
      const rec = ctx.recovery
      if (!rec.st) {
        const st = { skill: name, ticks: 0, hs: { busy: null, err: null } }
        st.alive = () => ctx.recovery === rec && rec.st === st && rec.action === name
        rec.st = st
        sk.reset()
      }
      const out = sk.tick(bot, ctx, rec.st)
      if (out !== 'running' && out !== 'done') banSkill(ctx, name)
      return out
    },
    verb: sk.meta.verb || name.replace(/_/g, ' '),
  }
  recover.RECOVER_ORDER.push(name)
  recover.RECOVER_CRITERIA[name] = sk.meta.description
  recover.RECOVER_SKILLS.add(name)
  BEHAVIOURS[name] = (bot, ctx) => recover.run(bot, ctx)
}

// Step state per ctx, keyed to the step instance (step.js stepGen).
const stepState = new WeakMap()

// Order args for one step skill (vf8e.17): the plan executive's count/who
// when they belong to THIS skill (ctx.taskPlanArgs.step === name), else
// nulls — a degraded pin the arbiter did not apply must never leak another
// step's args into an autonomous pick (codex P2).
function orderArgs(ctx, name) {
  let count = null
  let by = null
  try {
    const a = ctx && ctx.taskPlanArgs
    if (a && typeof a === 'object' && a.step === name) {
      if (typeof a.count === 'number' && a.count >= 1 && a.count <= 64) count = Math.floor(a.count)
      if (typeof a.by === 'string' && a.by.length >= 1 && a.by.length <= 32) by = a.by
    }
  } catch (_) { count = null; by = null }
  return { count, by }
}

function registerStep(sk, tables) {
  const { goal, STEP_ORDER, BEHAVIOURS } = tables
  const name = sk.name
  const verb = sk.meta.verb || name.replace(/_/g, ' ')
  let broken = false // a throwing/looping step feasible is off for the process (logged once)
  goal.MENU[name] = {
    feasible: (facts) => {
      if (broken || !usable(name)) return false
      const ok = sk.feasible(facts)
      if (ok && ok.error) broken = true
      return ok === true
    },
    chat: () => `on my own: ${verb}`,
    verb,
  }
  // Before rest ("nothing else fits"): the FSM reaches a skill only when no
  // hand step is feasible; the model sees it on every menu it is on.
  // vf8e.3: header `before` moves it ahead of a named hand step (a night
  // step must outrank gather), never at or above shelter: the night safety
  // steps stay first. An unknown or too-high name falls back to rest.
  let at = STEP_ORDER.indexOf(sk.meta.before)
  if (at <= STEP_ORDER.indexOf('shelter')) {
    if (sk.meta.before !== undefined) console.error(`skill ${name}: before=${sk.meta.before} refused, placed before rest`)
    at = STEP_ORDER.indexOf('rest')
  }
  STEP_ORDER.splice(at < 0 ? STEP_ORDER.length : at, 0, name)
  goal.STEP_CRITERIA[name] = sk.meta.description
  BEHAVIOURS[name] = (bot, ctx) => {
    const gen = stepGen(ctx)
    const args = orderArgs(ctx, name)
    let st = stepState.get(ctx)
    // A same-step re-order with new args (do gen_park 2, then do gen_park 9)
    // restarts the episode: the old st.count is stale (codex P2).
    if (!st || st.gen !== gen || st.skill !== name || st.count !== args.count || st.by !== args.by) {
      st = { gen, skill: name, ticks: 0, hs: { busy: null, err: null }, over: false, count: args.count, by: args.by }
      const me = st
      me.alive = () => stepState.get(ctx) === me && stepGen(ctx) === gen && ctx.step === name
      stepState.set(ctx, st)
      sk.reset({ count: args.count, by: args.by })
    }
    if (st.over) return // finished; decide() re-picks next tick
    const out = sk.tick(bot, ctx, st)
    if (out === 'running') return
    st.over = true
    if (out === 'done') stepDone(ctx, gen)
    else stepFailed(ctx, failReason(out), gen)
  }
}

let loaded = null

// Load every skill once per process (createTicker runs per join). Promoted
// dir first, so a SKILLS_DIR copy of a promoted name is skipped.
// Deferred requires: the tables' modules load inside the behaviours chain.
function load(env = process.env, opts = {}) {
  if (loaded && !opts.force) return loaded
  const recover = require('./behaviours/recover')
  const goal = require('./goal')
  const { STEP_ORDER } = require('./plan-consts')
  const { BEHAVIOURS } = require('./behaviours/index')
  const tables = { recover, goal, STEP_ORDER, BEHAVIOURS }
  const dirs = [opts.promotedDir || PROMOTED_DIR, env && env.SKILLS_DIR].filter(Boolean)
  const names = []
  for (const dir of dirs) {
    let files = []
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort() } catch (_) { continue }
    for (const f of files) {
      const file = path.join(dir, f)
      try {
        const { meta, sk, skip } = compile(file, fs.readFileSync(file, 'utf8'), env)
        if (skip) { console.log(`skill skip file=${f} reason=${skip}`); continue }
        if (BEHAVIOURS[meta.name] || recover.RECOVER_MENU[meta.name] || goal.MENU[meta.name]) {
          console.log(`skill skip file=${f} reason=name-taken name=${meta.name}`)
          continue
        }
        if (meta.kind === 'recover') registerRecover(sk, tables)
        else registerStep(sk, tables)
        names.push(meta.name)
      } catch (e) {
        console.log(`skill skip file=${f} reason=${JSON.stringify(short(e))}`)
      }
    }
  }
  console.log(`skills loaded n=${names.length} names=${names.join(',') || 'none'}`)
  loaded = names
  return names
}

module.exports = { enabled, load, parseHeader, compile, registerStep, registerRecover, disable, state, stepSkills, CALL_MS, TICK_BUDGET, PROMOTED_DIR, BAN_FAILS, deps }
