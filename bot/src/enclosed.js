'use strict'

// Enclosed escape (prod 2026-11-15 bot3: trapped inside its own castle for
// 2 h, every action path=noPath, recover dig_step failed:protected x54).
// Detect: noPath on >= DISTINCT targets within WINDOW_MS while the body has
// not moved. Escape: open ONE 1x2 doorway in the bot's OWN build (castle plan
// cell, own placement, house wall) at feet level, toward the outside, over a
// solid floor; never a container/bed/door, never anyone else's build.
// Cheapest first (prod 12:00 tore up 20 wall cells): climb onto a wall top
// when the sky is open (0 broken), else the fewest-own-cells doorway, with
// at most MAX_OWN own cells broken per escape. trapsSelf is the prevention
// the builders call before each placement. The
// castle scan re-lays the opened plan cells (cursor reset below), and the
// cells are kept on ctx.enclosedEscapes for the log/status.
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const castle = require('./castle')
const { breakable, COST, OK, stuckDeny, stuckCost, relay, KEEP, recoverNote, isInside } = require('./behaviours/util')
const { timeWord } = require('./site')
const { nightHome } = require('./residence')
const { countItems } = require('./perception')
const temporaryEgress = require('./temporary-egress')
const yardStep = require('./yard-step')
const shaftEgress = require('./shaft-egress')
const reach = require('./reach')

const WINDOW_MS = 60000
const DISTINCT = 3
const MOVED = 3
const EPISODE_MS = 180000
const EXIT_STALL_MS = 10000
const LAYERS = 2 // own-build cell pairs tunnelled per direction
const DOWN_MAX = 48 // floor cells one descent may dig
const FALL_SCAN = 64 // landing search depth (void/lava = no descent)
const HP_MARGIN = 4 // health a fall must leave
const CAGE_LOG_AT = 3 // refusals at one spot before the 3x3x3 dump
const COLLECT_MS = 8000 // pick up a broken container's drops this long
const MAX_OWN = 4 // own cells one escape may break, all directions together (prod 12:00: 20 torn up)
const UP_MAX = 6 // pillar height the up leg may climb
const TRAP_R = 8 // trapsSelf flood radius
const OPEN_R = 16 // walkable this far = not enclosed
const SKY = 24
const REACH = 4
const GRACE_MS = 300000 // recover digs share the own-build allowance this long (util STUCK_GRACE_MS)
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const sessions = new WeakMap()

function st(ctx) {
  let s = sessions.get(ctx)
  if (!s) { s = { seen: new Map(), anchor: null, ep: null, coolUntil: 0 }; sessions.set(ctx, s) }
  return s
}
function at(bot, x, y, z) { try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null } }
function air(b) { return !!b && b.boundingBox === 'empty' && !/water|lava/.test(b.name) }
// A wooden door/gate opens: a room with one is not a cage (iron needs redstone).
function pass(b) { return air(b) || (!!b && /(?<!iron)_door$|fence_gate$/.test(b.name)) }
function goalPoint(bot, ctx) {
  const g = bot.pathfinder?.goal
  // Different prep fills otherwise all count as one failed "castle" route.
  return ctx.castle?.phase === 'prep' && ctx.step === 'castle' && g instanceof goals.GoalPlaceBlock ? g.pos : g
}
function targetKey(g, ctx) {
  if (g && [g.x, g.y, g.z].every(Number.isFinite)) return `${Math.floor(g.x)},${Math.floor(g.y)},${Math.floor(g.z)}`
  return String((ctx.lastDecision && ctx.lastDecision.action) || ctx.step || 'none')
}

// Shared footing blocks pillar placement. Leave the wall base as a step
// and open only matching masonry leading to a loaded gallery landing.
function galleryExit(bot, ctx, f) {
  const st = ctx.castle
  if (!st?.fleetProject || st.phase !== 'prep' || st.blueprintVersion !== 200006 ||
      !bot.entity.onGround ||
      !air(at(bot, f.x, f.y + 2, f.z))) return null
  // The upper wall doubles as a stair from a torch-topped scaffold.
  // Leave the footing intact and re-lay only the cap.
  const floor = at(bot, f.x, f.y - 1, f.z)?.name
  // Gothic outer ledge: the inner plank floor is one block lower.
  // Leave the sill and lintel intact and queue both wall cells for repair.
  if (f.y === st.site.y + 12 && floor === 'tuff') {
    for (const [dx, dz] of DIRS) {
      const x = f.x + dx, z = f.z + dz, y = f.y
      const sill = at(bot, x, y - 1, z)
      if (sill?.name !== 'andesite' || !castle.protects(st, sill.position, sill.name)) continue
      if (!at(bot, x + dx, y - 2, z + dz)?.name.endsWith('_planks') ||
          ![-1, 0, 1].every(h => air(at(bot, x + dx, y + h, z + dz)))) continue
      if (Object.values(bot.players || {}).some(player => {
        const p = player?.entity?.position
        return p && p.y >= y - 1 && Math.abs(p.x - x - 0.5) < 0.81 && Math.abs(p.z - z - 0.5) < 0.81
      })) continue
      const wall = [at(bot, x, y, z), at(bot, x, y + 1, z)]
      if (!wall.every((b, i) => air(b) || (b?.name === (i ? 'andesite' : 'cobblestone') &&
          castle.protects(st, b.position, b.name) && breakable(bot, ctx, b) === 'own'))) continue
      return { cut: wall.find(b => !air(b)), x: x + dx, y: y - 1, z: z + dz, stair: true }
    }
    return null
  }
  const stair = f.y === st.site.y + 15 && floor === 'birch_stairs'
  const high = f.y === st.site.y + 13 && floor === 'tuff'
  const parapet = f.y === st.site.y + 17 && floor === 'dirt' && air(at(bot, f.x, f.y, f.z))
  const upper = parapet || ((high || (f.y === st.site.y + 10 && floor === 'dirt')) && at(bot, f.x, f.y, f.z)?.name === 'torch')
  if (!stair && !upper && (f.y !== st.site.y + 4 || !floor?.endsWith('_planks'))) return null
  const material = high ? 'tuff' : upper ? 'andesite' : 'cobblestone'
  for (const [dx, dz] of DIRS) {
    const x = f.x + dx, z = f.z + dz
    const base = at(bot, x, f.y, z)
    if (!stair && base?.name !== (upper && !high ? 'tuff' : 'cobblestone')) continue
    if (upper && !castle.protects(st, base.position, base.name)) continue
    if (Object.values(bot.players || {}).some(player => {
      const p = player?.entity?.position
      return p && p.y >= f.y + 1 && Math.abs(p.x - x - 0.5) < 0.81 && Math.abs(p.z - z - 0.5) < 0.81
    })) continue
    const column = [1, 2, 3].map(d => at(bot, x, f.y + d, z))
    // The top stair ends against a two-block wall above the next floor.
    // Keep the sill and use the existing exact-cell repair queue.
    if (stair) {
      if (base?.name !== 'tuff' || !castle.protects(st, base.position, base.name)) continue
      if (!column.every((b, i) => air(b) || (i < 2 && b?.name === 'andesite' &&
          castle.protects(st, b.position, b.name) && breakable(bot, ctx, b) === 'own'))) continue
      const landing = at(bot, x + dx, f.y, z + dz)
      if (landing?.name !== 'birch_planks' || ![1, 2, 3].every(h => air(at(bot, x + dx, f.y + h, z + dz)))) continue
      return { cut: column.find(c => !air(c)), x: x + dx, y: f.y + 1, z: z + dz, stair: true }
    }
    if (!column.every((b, i) => air(b) || ((!upper || i === 0) && b?.name === material && castle.protects(st, b.position, b.name) && breakable(bot, ctx, b) === 'own'))) continue
    if (!air(at(bot, x, f.y + 4, z))) continue
    for (const sign of [-1, 1]) {
      const a = x + sign * dz, b = z + sign * dx
      const step = at(bot, a, f.y + 1, b)
      if (parapet && (step?.name !== 'tuff' || !castle.protects(st, step.position, step.name))) continue
      if ((parapet || step?.name === material) && air(at(bot, a, f.y + 2, b)) && air(at(bot, a, f.y + 3, b))) {
        return { cut: column.find(c => !air(c)), x: a, y: f.y + 2, z: b }
      }
    }
  }
  return null
}

// Exit directions, best first: the first layer (both body cells) diggable or
// own build, solid floor under it (never a drop), no lava; fewest own cells,
// then pointing away from the castle centre. The tunnel walks each in turn.
function pickExits(bot, ctx, feet) {
  const site = ctx.castle && ctx.castle.site
  const out = []
  for (const [dx, dz] of DIRS) {
    const x = feet.x + dx, z = feet.z + dz
    const cells = [at(bot, x, feet.y, z), at(bot, x, feet.y + 1, z)]
    const v = cells.map((b) => breakable(bot, ctx, b))
    if (!v.every(OK) || !layerSafe(bot, x, feet.y, z, dx, dz)) continue
    if (cells.every(air)) continue // already open: not the wall that traps us
    const cost = cells.reduce((a, b, i) => a + (air(b) ? 0 : COST[String(v[i])]), 0)
    const away = site ? -((site.x - feet.x) * dx + (site.z - feet.z) * dz) : 0
    out.push({ dx, dz, score: cost * 10 - away })
  }
  return out.sort((a, b) => a.score - b.score)
}
function pickExit(bot, ctx, feet) { return pickExits(bot, ctx, feet)[0] || null }
function layerSafe(bot, x, y, z, dx, dz) {
  const floor = at(bot, x, y - 1, z)
  if (!floor || floor.boundingBox !== 'block') return false
  return ![at(bot, x, y + 2, z), at(bot, x + dx, y, z + dz), at(bot, x + dx, y + 1, z + dz)].some((b) => b && /lava/.test(b.name))
}
// Outside: open sky over the body cells (the castle is roofed inside).
function outside(bot, x, y, z) {
  for (let dy = 2; dy <= SKY; dy++) if (!air(at(bot, x, y + dy, z))) return false
  return true
}

function log(m) { console.log(m) }

// Up leg: scaffold in the pack and a neighbour column (own wall or not)
// whose top is within UP_MAX: pillar to its top and step onto it, digging
// any breakable cell over the head on the way (a roof). Fewest digs, then
// lowest top; null when no column qualifies.
function planUp(bot, ctx, feet) {
  if (countItems(bot, (n) => n === 'dirt' || n === 'cobblestone') <= 0) return null
  const head = []
  for (let y = feet.y + 2; y <= feet.y + UP_MAX + 1; y++) {
    const b = at(bot, feet.x, y, feet.z)
    const r = air(b) ? 0 : breakable(bot, ctx, b)
    head.push(r === 0 ? 0 : OK(r) ? COST[String(r)] : Infinity)
  }
  const cost = (h) => head.slice(0, h - feet.y).reduce((a, n) => a + n, 0)
  let best = null
  for (const [dx, dz] of DIRS) {
    const x = feet.x + dx, z = feet.z + dz
    for (let h = feet.y + 1; h <= feet.y + UP_MAX; h++) {
      const floor = at(bot, x, h - 1, z)
      if (air(floor)) {
        // A two-block trench can have an intact grass rim over a hollow.
        // Only climb through clear air, without opening a ceiling.
        if (h === feet.y + 1 && ctx.castle?.fleetProject && ctx.castle.blueprintVersion === 200006 &&
            ctx.castle.phase === 'complete' && cost(h + 1) === 0 && at(bot, x, h, z)?.name === 'grass_block' &&
            air(at(bot, x, h + 1, z)) && air(at(bot, x, h + 2, z))) continue
        break
      }
      if (!air(at(bot, x, h, z)) || !air(at(bot, x, h + 1, z))) continue
      const c = cost(h)
      // Prefer a solid rim, but keep the bed as a last resort over digging through crops.
      const solid = floor?.boundingBox === 'block' && floor.name !== 'farmland'
      if (c < Infinity && (!best || c < best.c ||
          (c === best.c && (solid !== best.solid ? solid : h < best.h)))) best = { x, z, h, c, solid }
      break
    }
  }
  return best
}

// Down leg (prod 2026-11-15 bot3: an hour on a 96-high pillar top, every
// side a drop): dig the floor cell under the feet (same cost rules; the
// work rules' 'below-feet' veto is what we want here) when the fall below
// it lands on solid ground with damage inside the health margin, or in
// water; never into lava or the void. Returns { block, why } or { no }.
function planDown(bot, ctx, feet) {
  if (process.env.BOT_BODY === 'baritone' && ctx.work === false && ctx.followName) return { no: 'follow' }
  // A worker in a missing field cell can stand another fraction lower on tilled soil.
  const site = ctx.farmBuild?.site
  if (site && feet.y <= site.y && feet.y >= site.y - 2 &&
      require('./farm-plan').inField(feet.x - site.x, feet.z - site.z)) return { no: 'farm-floor' }
  if (fleetCastleWork(ctx)) return { no: 'fleet-castle-return' }
  // A descent off a pillar must stop at castle grade. A safe one-block
  // fall says nothing about an exit below the yard or under its tunnels.
  const project = ctx.castle
  // Autonomous steps can change while trapped. Keep the same floor outside the yard, including
  // when a single cut above grade would drop through a shaft into water.
  const gradeBound = process.env.BOT_BODY === 'baritone' && project?.phase === 'complete' &&
    (ctx.step === 'castlefetch' || ctx.step === 'gohome' || ctx.step === 'gocastle' ||
      require('./behaviours/packroom').ordinaryStorageWork(ctx, true))
  if (process.env.BOT_BODY === 'baritone' && project?.phase === 'complete' &&
      feet.y <= project.site?.y && (gradeBound || castle.onSite(project, feet, 1, Infinity))) return { no: 'castle-floor' }
  // During lighthouse upkeep the occupied residence lives on the shelf.
  // Check the landing too, so one cut cannot drop through its yard.
  const shelf = ctx.castleShelf
  const shelfGrade = process.env.BOT_BODY === 'baritone' && shelf?.phase === 'complete' && shelf.site &&
    castle.onSite(shelf, feet, 1, Infinity) ? shelf.site.y : -Infinity
  if (feet.y <= shelfGrade) return { no: 'castle-floor' }
  const floor = at(bot, feet.x, feet.y - 1, feet.z)
  if (!floor || air(floor)) return { no: 'no-floor' }
  if (require('./flat-surfaces').protectedFloor(bot, ctx, floor.position)) return { no: 'flat-floor' }
  // The floor under a trapped flat worker can be a log over open water.
  // Leave it intact as the jump-fill reference instead of dropping through.
  const f = ctx.flat
  if (f && !f.parked && f.phase === 'fill' && Number.isInteger(f.level) && feet.y <= f.level &&
      Math.max(Math.abs(feet.x - f.cx), Math.abs(feet.z - f.cz)) <= f.r && floor.name?.endsWith('_log')) return { no: 'flat-log' }
  let why = breakable(bot, ctx, floor)
  if (why === 'below-feet' || why === 'trap') why = 'nat'
  if (!OK(why)) return { no: why }
  for (let y = feet.y - 2; y >= feet.y - 1 - FALL_SCAN; y--) {
    if (y + 1 < shelfGrade || (gradeBound && y + 1 < project.site?.y)) return { no: 'castle-floor' }
    const b = at(bot, feet.x, y, feet.z)
    if (!b) return { no: 'void' }
    if (/lava/.test(b.name)) return { no: 'lava' }
    if (/water/.test(b.name) && shelfGrade > -Infinity) return { no: 'castle-floor' }
    if (/water/.test(b.name)) return gradeBound ? { no: ctx.step === 'castlefetch' ? 'supply-water' : 'home-water' } : { block: floor, why }
    if (air(b)) continue
    const fall = feet.y - 1 - (y + 1)
    const hp = typeof bot.health === 'number' ? bot.health : 20
    return fall <= 3 || fall - 3 < hp - HP_MARGIN ? { block: floor, why } : { no: `fall-${fall}` }
  }
  return { no: 'void' }
}

function fleetCastleWork(ctx) {
  return !!(ctx?.castle?.fleetProject && ctx.castle.site && !ctx.castle.parked && ctx.castle.phase !== 'complete' &&
    require('./behaviours/packroom').ordinaryStorageWork(ctx, true) && !(ctx.home?.ownerRequestedBuild && !ctx.home.built))
}
function cage(bot, f) {
  const rows = []
  for (let dy = -1; dy <= 1; dy++) {
    const r = []
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) { const b = at(bot, f.x + dx, f.y + dy, f.z + dz); r.push(b ? b.name : '?') }
    rows.push(`y${dy >= 0 ? '+' : ''}${dy}=[${r.join(',')}]`)
  }
  return rows.join(' ')
}

// Walkable stance with `solidAt` (a planned placement) counted as solid.
function stanceAt(bot, x, y, z, solidAt) {
  const isS = (yy) => solidAt && solidAt.x === x && solidAt.y === yy && solidAt.z === z
  if (isS(y) || isS(y + 1) || !pass(at(bot, x, y, z)) || !pass(at(bot, x, y + 1, z))) return false
  // A planned cell can block the way, but only a real floor can support an exit.
  if (isS(y - 1)) return false
  const f = at(bot, x, y - 1, z)
  return !!f && f.boundingBox === 'block' && !/lava/.test(f.name)
}
// BFS over walkable stances within r of `from`; escaped = a stance past r.
function flood(bot, from, solidAt, r, checkDrops = false) {
  const seen = new Map()
  const q = [from]
  seen.set(`${from.x},${from.y},${from.z}`, from)
  for (let i = 0; i < q.length && i < 4000; i++) {
    const c = q[i]
    for (const [dx, dz] of DIRS) {
      for (const dy of [0, 1, -1]) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
        const k = `${n.x},${n.y},${n.z}`
        if (seen.has(k)) continue
        // The jump needs overhead clearance, not a second floor at our feet.
        if (dy === 1 && ((solidAt?.x === c.x && solidAt.y === c.y + 2 && solidAt.z === c.z) ||
            !pass(at(bot, c.x, c.y + 2, c.z)))) continue
        if (checkDrops && dy === -1 && !pass(at(bot, n.x, c.y + 1, n.z))) continue
        if (!stanceAt(bot, n.x, n.y, n.z, solidAt)) continue
        if (Math.abs(n.x - from.x) > r || Math.abs(n.z - from.z) > r) return { escaped: true, seen, order: q }
        seen.set(k, n)
        q.push(n)
        break
      }
    }
  }
  return { escaped: false, seen, order: q }
}
// Prevention: would placing `cell` seal the bot's walkable pocket (it could
// walk out past TRAP_R before, not after)? Returns the nearest stance that
// stays outside the sealed pocket (move there first), {} when none, or null
// when the placement is safe. Any build plan.
function trapsSelf(bot, cell) {
  const p = bot && bot.entity && bot.entity.position
  if (!p || typeof bot.blockAt !== 'function') return null
  const feet = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  if (Math.abs(cell.x - feet.x) > TRAP_R || Math.abs(cell.z - feet.z) > TRAP_R) return null
  const before = flood(bot, feet, null, TRAP_R)
  if (!before.escaped) return null // already closed by design (roofed room): not this cell's doing
  const after = flood(bot, feet, cell, TRAP_R)
  if (after.escaped) return null
  for (const n of before.order) {
    if (!after.seen.has(`${n.x},${n.y},${n.z}`) && stanceAt(bot, n.x, n.y, n.z, cell)) return n
  }
  return {}
}

// h0lo.40 (prod bot5: 216 ticks action=enclosed, no goal, no motion): a saved
// quarry return that holds the body RESUME_STALL_MS without moving or digging
// is retired, so the goal arbiter gets the body back.
const RESUME_STALL_MS = 60000
function resumeStalled(bot, ctx, now, retireQuarry) {
  if (!retireQuarry) return false
  const s = st(ctx)
  const p = bot.entity.position
  const entry = ctx.castle.quarryEntrance
  const r = s.rq
  // Any gap (pause, repair, another owner) or a new entrance restarts the clock.
  const gap = Math.max(5000, 3 * (Number(process.env.BRAIN_TICK_MS) || 1000))
  if (!r || r.entry !== entry || now - r.seen > gap || bot.targetDigBlock ||
      Math.hypot(p.x - r.x, p.z - r.z) + Math.abs(p.y - r.y) >= 1) {
    s.rq = { x: p.x, y: p.y, z: p.z, entry, since: now, seen: now }
    return false
  }
  r.seen = now
  if (now - r.since < RESUME_STALL_MS) return false
  log(`enclosed quarry return stalled ${Math.round((now - r.since) / 1000)}s: retiring saved return`)
  s.rq = null
  retireQuarry(bot, ctx)
  temporaryEgress.terrain.clearWalk(bot, ctx)
  return true
}

// The five-minute dig allowance can follow a successful escape all the way home.
function safeStay(bot, ctx) {
  if (process.env.BOT_BODY !== 'baritone' || ctx.step !== 'stay' || ctx.stepStatus !== 'running') return false
  const time = timeWord(bot)
  if (time !== 'night' && time !== 'dusk') return false
  const home = nightHome(ctx, bot.entity?.position)
  return !!home?.built && isInside(bot, home)
}

// A doorway below a fence may only lead into another two-deep hole.
// Walk to our own open repair column and rebuild it underfoot to grade.
function repairExit(bot, ctx, feet) {
  const shelf = ctx.castleShelf
  if (process.env.BOT_BODY !== 'baritone' || shelf?.phase !== 'complete' || !shelf.site ||
      !bot.game?.dimension || !bot.entity.onGround || !castle.onSite(shelf, feet, 1, 2)) return
  const grade = shelf.site.y
  if (feet.y >= grade) return
  const clear = (x, y, z) => at(bot, x, y, z)?.name === 'air'
  for (const cell of ctx.scars || []) {
    const { x, y, z } = cell
    if (y !== feet.y || cell.dim !== bot.game.dimension || cell.cause !== 'escape' ||
        Math.abs(x - feet.x) + Math.abs(z - feet.z) > 2 || !castle.onSite(shelf, cell, 1, 2) ||
        !['cobblestone', 'dirt', 'grass_block', 'deepslate_tiles', 'diorite'].includes(at(bot, x, y - 1, z)?.name)) continue
    const path = []
    let a = feet.x, b = feet.z
    while (a !== x || b !== z) {
      if (b !== z) b += Math.sign(z - b)
      else a += Math.sign(x - a)
      path.push({ x: a, z: b })
    }
    if (path.some(p => !stanceAt(bot, p.x, y, p.z) || !clear(p.x, y, p.z) || !clear(p.x, y + 1, p.z))) continue
    const fills = (ctx.scars || []).filter(e => e.x === x && e.z === z && e.dim === cell.dim &&
      e.cause === 'escape' && e.y >= y && e.y < grade && ['deepslate_tiles', 'diorite', 'cobblestone'].includes(e.name))
    if (fills.length !== grade - y || !fills.some(e => e.y === y) || !fills.every(e => clear(x, e.y, z) &&
        countItems(bot, n => n === e.name) >= fills.filter(f => f.name === e.name).length)) continue
    if (clear(x, grade, z) && clear(x, grade + 1, z) && clear(x, grade + 2, z)) return { fills, path, x, z, grade }
  }
}

// Record noPath targets; true = the escape owns this tick.
// retireQuarry: castleQuarry.retireSaved, passed in (castle-quarry -> castle -> enclosed cycle).
// Breath cancels the goal, so a trapped swimmer can keep surfacing
// without ever accumulating three distinct noPath targets.
function repeatedSurfacing(bot, ctx, s, feet, now) {
  const cycle = ctx.breathCoolUntil
  if (!cycle || ctx.breath || cycle < now - 10000 || s.surfaced?.cycle === cycle ||
      at(bot, feet.x, feet.y, feet.z)?.name !== 'water' || !air(at(bot, feet.x, feet.y + 1, feet.z))) return false
  const old = s.surfaced
  s.surfaced = { ...feet, cycle }
  return old && cycle - old.cycle <= 90000 && Math.hypot(feet.x - old.x, feet.y - old.y, feet.z - old.z) <= 2
}

// A two-high landing under a lip cannot be entered from one level up.
// Only open the surveyed dirt scaffold on the west Gothic shelf.
function shelfExit(bot, ctx, feet) {
  const c = ctx.castle
  if (ctx.step !== 'castle' || !c?.fleetProject || c.phase !== 'prep' || c.blueprintVersion !== 200006 ||
      c.rot !== 1 || c.site?.x !== 143 || c.site.y !== 64 || c.site.z !== -13 ||
      !bot.entity.onGround || feet.x !== 162 || feet.y !== 86 || feet.z < 45 || feet.z > 47) return null
  const landing = { x: 163, y: 85, z: 45 }
  const cap = at(bot, 163, 87, 45)
  if (cap?.name !== 'dirt' || at(bot, 163, 84, 45)?.name !== 'dirt' ||
      ![85, 86].every(y => air(at(bot, 163, y, 45))) ||
      ![88, 89].every(y => at(bot, 163, y, 45)?.name === 'dirt') ||
      castle.protects(c, cap.position, cap.name) || breakable(bot, { ...ctx, castleClear: true }, cap) !== null) return null
  const pocket = flood(bot, feet, null, OPEN_R, true)
  if (pocket.escaped || !pocket.seen.has('162,86,45') || !flood(bot, landing, null, OPEN_R, true).escaped) return null
  return { cap, landing }
}

function tick(bot, ctx, now = Date.now(), resumeQuarry, skipLegacy = false, retireQuarry) {
  if (!bot.entity || !bot.entity.position || typeof bot.blockAt !== 'function') return false
  const repair = temporaryEgress.maintain(bot, ctx, now)
  if (repair !== null) return repair
  if (ctx.castle?.quarryEntrance && !shaftEgress.restoringAtFooting(bot, ctx) &&
      resumeQuarry?.(bot, ctx, now, () => !shaftEgress.reserved(bot, ctx))) return !resumeStalled(bot, ctx, now, retireQuarry)
  st(ctx).rq = null // the resume declined: ownership was handed off
  const quarry = temporaryEgress.retry(bot, ctx, now)
  if (quarry !== null) return quarry
  const shaft = shaftEgress.tick(bot, ctx, now, skipLegacy)
  if (shaft !== null) return shaft
  const s = st(ctx)
  const p = bot.entity.position
  const feet = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  if (safeStay(bot, ctx)) {
    skipLegacy = true
    s.seen.clear()
    s.trapped = false
    ctx.enclosedUntil = 0
  }
  if (s.ep) {
    if (!skipLegacy) return run(bot, ctx, s, feet, now)
    if (s.ep.stair) temporaryEgress.terrain.clearWalk(bot, ctx)
    if (s.ep.digging) return true // let an already dispatched operation settle
    if (s.ep.rec && ctx.recovery === s.ep.rec) ctx.recovery = null
    if (s.ep.goal && s.ep.goal === bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
    s.ep = null
  }
  const moved = s.anchor && Math.hypot(p.x - s.anchor.x, p.z - s.anchor.z) + Math.abs(p.y - s.anchor.y) > MOVED
  if (moved) { s.seen.clear(); s.trapped = false }
  // Once detected here, a still-stuck body re-tries each cooldown instead of
  // leaving recover to shuffle (prod 2026-11-15: sidestep/wait no-progress for an hour).
  const surfaced = !skipLegacy && repeatedSurfacing(bot, ctx, s, feet, now)
  const again = (surfaced || (s.trapped && ctx.stuck)) && now >= s.coolUntil
  if (!again) {
    if (ctx.lastPathStatus !== 'noPath') return false
    // h0lo.43: an access build's noPath cycles castle targets by design (prod bot5 62x false enclosed).
    // v2 only, and only for a goal at the access target (another step's noPath still counts).
    const g = goalPoint(bot, ctx)
    if (ctx.reachBuild?.how === 'baritone' && g && [g.x, g.y, g.z].every(Number.isFinite) && reach.nearTarget(ctx, { x: Math.floor(g.x), y: Math.floor(g.y), z: Math.floor(g.z) }, now)) return false
    if (!s.seen.size) s.anchor = { x: p.x, y: p.y, z: p.z }
    s.seen.set(targetKey(g, ctx), now)
    for (const [k, t] of s.seen) if (now - t > WINDOW_MS) s.seen.delete(k)
    if (s.seen.size < DISTINCT || now < s.coolUntil) return false
  }
  s.seen.clear()
  // The quarry's observed entry is the return target. A wide cave floor
  // can pass the local flood without offering a way back to that entry.
  if (temporaryEgress.isQuarryReturn(bot, ctx, now)) return temporaryEgress.start(bot, ctx, now)
  if (skipLegacy) return false // the verified surface walk owns this covered position
  // A walkable way out (doors included) is not enclosed: a castle room is closed by design
  // (prod bot3: own planks broken and re-laid 10x). noPath there is the planner's, not a cage.
  if (flood(bot, feet, null, OPEN_R).escaped) {
    const shelf = shelfExit(bot, ctx, feet)
    if (shelf) {
      s.ep = { mode: 'shelf', start: now, cells: [], own: 0, landing: shelf.landing }
      return dig(bot, ctx, s.ep, shelf.cap, null)
    }
    log(`enclosed skip at ${feet.x},${feet.y},${feet.z}: walkable exit`)
    s.coolUntil = now + WINDOW_MS
    return false
  }
  s.trapped = true
  ctx.enclosedUntil = Date.now() + GRACE_MS // recover: own-cell digs allowed, no sidestep shuffle
  log(`enclosed at ${feet.x},${feet.y},${feet.z}`)
  // A swimmer can straddle the current with its centre over air. Step
  // straight onto a level bed before attempting any excavation.
  if (bot.entity.isInWater && !bot.entity.onGround && at(bot, feet.x, feet.y, feet.z)?.name === 'air') {
    for (const [dx, dz] of DIRS) {
      const up = { x: feet.x + dx, z: feet.z + dz, h: feet.y }
      if (at(bot, up.x, up.h - 1, up.z)?.name !== 'farmland') continue
      s.ep = { up, edge: true, goal: bot.pathfinder?.goal, start: now, cells: [], own: 0 }
      if (farmStep(bot, ctx, s.ep, feet)) return true
      s.ep = null
    }
  }
  if (galleryExit(bot, ctx, feet)) {
    s.ep = { mode: 'gallery', origin: feet, start: now, cells: [], own: 0 }
    return run(bot, ctx, s, feet, now)
  }
  const repairColumn = repairExit(bot, ctx, feet)
  if (repairColumn) {
    s.ep = { repairColumn, mode: 'repair', start: now, cells: [], own: 0 }
    return run(bot, ctx, s, feet, now)
  }
  const stair = yardStep.plan(bot, ctx, feet)
  if (stair) {
    s.ep = { stair, mode: 'yard-step', start: now, cells: [], own: 0 }
    return run(bot, ctx, s, feet, now)
  }
  const dirs = pickExits(bot, ctx, feet)
  if (surfaced) {
    // Step onto the first dry footing, even under a roof. Never dig
    // down into the flooded column to resolve a breathing loop.
    const bank = DIRS.find(([dx, dz]) => stanceAt(bot, feet.x + dx, feet.y, feet.z + dz))
    if (bank) dirs.unshift({ dx: bank[0], dz: bank[1] })
    if (!dirs.length) return false
    s.ep = { bank: true, dirs, di: 0, k: 1, origin: feet, start: now, cells: [], own: 0 }
    log(`enclosed surfacing at ${feet.x},${feet.y},${feet.z}`)
    return run(bot, ctx, s, feet, now)
  }
  // The previous pillar can survive an interrupted landing or a restart.
  let up = planUp(bot, ctx, feet)
  if (!up && ctx.litter?.some(e => e.reason === 'pillar_up' && e.x === feet.x && e.z === feet.z &&
      e.y === feet.y - 1 && e.name === at(bot, e.x, e.y, e.z)?.name)) {
    for (const [dx, dz] of DIRS) {
      const x = feet.x + dx, z = feet.z + dz, h = feet.y
      if (at(bot, x, h - 1, z)?.name === 'farmland' && air(at(bot, x, h, z)) && air(at(bot, x, h + 1, z))) {
        up = { x, z, h }
        break
      }
    }
  }
  const down = planDown(bot, ctx, feet)
  if (!dirs.length && !up && down.no) {
    log(`enclosed escape refused: no breakable doorway, no climb, no descent (${down.no})`)
    const k = `${feet.x},${feet.y},${feet.z}`
    s.refused = s.refusedAt === k ? (s.refused || 0) + 1 : 1
    s.refusedAt = k
    if (s.refused === CAGE_LOG_AT) log(`enclosed cage at ${k}: ${cage(bot, feet)}`)
    s.coolUntil = now + WINDOW_MS
    return false
  }
  // Cheapest first: climb (0 broken), then the doorway with the fewest own cells, then down.
  recoverNote(ctx, 'escapes')
  s.ep = { dirs, di: 0, k: 1, origin: feet, start: now, digging: false, cells: [], own: 0, up, rec: up ? { action: 'pillar_up', st: null, initialGoal: bot.pathfinder?.goal } : null,
    canDown: !down.no, mode: !dirs.length && !up ? 'down' : null, downDigs: 0 }
  return run(bot, ctx, s, feet, now)
}

function run(bot, ctx, s, feet, now) {
  const ep = s.ep
  const finish = (outcome) => {
    if (ep.stair) temporaryEgress.terrain.clearWalk(bot, ctx)
    s.ep = null
    s.coolUntil = now + WINDOW_MS
    if (ep.rec && ctx.recovery === ep.rec) ctx.recovery = null
    if (bot.pathfinder && ep.goal && bot.pathfinder.goal === ep.goal) bot.pathfinder.setGoal(null)
    log(`enclosed escape mode=${ep.mode || (ep.up ? 'up' : 'door')} broken=${ep.own} outcome=${outcome} cells=${ep.cells.map((c) => `${c.x},${c.y},${c.z}`).join(' ')}`)
    return false
  }
  // Door/up exhausted: descend if the floor allows it, else give up.
  const fail = (outcome) => {
    if (!ep.canDown || ep.mode === 'down' || fleetCastleWork(ctx)) return finish(outcome)
    log(`enclosed escape down after=${outcome}`)
    if (ctx.recovery === ep.rec) ctx.recovery = null
    ep.up = null
    ep.mode = 'down'
    return true
  }
  // Flat workers can straddle the hole they just opened or stall walking
  // off a pillar. Hand back to ordinary recovery without trying another cut.
  const flat = ctx.flat && !ctx.flat.parked && !ctx.paused && !ctx.bring && !ctx.lead && !ctx.comehome && !ctx.gocastle
  const stalled = () => {
    // A rejected pillar landing can otherwise own the body for three minutes.
    if (!flat && !ep.up) return false
    if (bot.entity.onGround === false) return false
    const a = ep.wait
    if (!a || a.x !== feet.x || a.y !== feet.y || a.z !== feet.z || a.dug !== ep.cells.length) {
      ep.wait = { ...feet, dug: ep.cells.length, since: now }
      return false
    }
    if (now - a.since < EXIT_STALL_MS || (!flat && ctx.lastPathStatus !== 'noPath')) return false
    ctx.enclosedUntil = 0 // stop granting own-build digs and allow sidesteps again
    return true
  }
  const walk = (x, y, z) => {
    if (stalled()) return (!flat && farmStep(bot, ctx, ep, feet)) || finish('stalled-walk')
    const g = bot.pathfinder && bot.pathfinder.goal
    if (g && g === ep.goal && g.x === x && g.y === y && g.z === z) return true
    if (bot.pathfinder) { ep.goal = new goals.GoalBlock(x, y, z); bot.pathfinder.setGoal(ep.goal) }
    return true
  }
  const nextDir = (why) => {
    log(`enclosed escape dir=${ep.dirs[ep.di].dx},${ep.dirs[ep.di].dz} stop=${why}`)
    ep.di++
    ep.k = 1
    ep.origin = feet
    return ep.di < ep.dirs.length ? true : fail('refused:all-dirs')
  }
  if (now - ep.start > (ep.bank ? 15000 : EPISODE_MS)) return finish('timeout')
  if (ep.stair) return yardStep.tick(bot, ctx, ep, now, () => sessions.get(ctx)?.ep === ep, finish)
  if (ep.repairColumn) {
    const { x, z, grade, path, fills } = ep.repairColumn
    if (now - ep.start > 30000) return finish('repair-timeout')
    if (ep.rec) {
      if (ctx.recovery !== ep.rec) return finish('preempted')
      const result = module.exports.pillar(bot, ctx)
      if (result !== 'done') return result === 'running' || finish(result)
      ctx.recovery = ep.rec = null
    }
    if (feet.x === x && feet.z === z && feet.y === grade && bot.entity.onGround &&
        fills.every(e => at(bot, x, e.y, z)?.name === e.name)) return finish('out')
    const next = repairExit(bot, ctx, feet)
    if (!next || next.x !== x || next.z !== z) return finish('repair-changed')
    if (next.path.length) {
      const p = next.path[0]
      if (!path.some(q => q.x === p.x && q.z === p.z)) return finish('off-route')
      return walk(p.x, feet.y, p.z)
    }
    if (ep.aligning) return true
    bot.pathfinder.setGoal(null)
    // GoalBlock can stop with the shoulder still under the fence. Centre
    // before arming the jump, then check the entire repair again next tick.
    if (!shaftEgress.centered(bot, feet)) {
      const footing = at(bot, x, feet.y - 1, z)?.stateId
      if (!Number.isInteger(footing) || (ep.alignAttempts = (ep.alignAttempts || 0) + 1) > 3) return finish('off-centre')
      const live = () => sessions.get(ctx)?.ep === ep && !ctx.paused && !bot.pathfinder.goal
      ep.aligning = true
      shaftEgress.centerShaft(bot, ep, feet, footing, live).catch(() => false).finally(() => { ep.aligning = false })
      return true
    }
    ctx.recovery = ep.rec = { action: 'pillar_up', exactFill: next.fills.find(e => e.y === feet.y) }
    return true
  }
  if (ep.digging) return true
  if (ep.mode === 'shelf') {
    const { x, y, z } = ep.landing
    if (ep.failed || now - ep.start > EXIT_STALL_MS || !air(at(bot, x, y + 2, z)) ||
        !stanceAt(bot, x, y, z)) return finish('shelf-changed')
    if (feet.x === x && feet.y === y && feet.z === z) return finish('out')
    return walk(x, y, z)
  }
  if (ep.mode === 'gallery') {
    if (ep.failed || now - ep.start > 20000) return finish('gallery-failed')
    if (bot.entity.onGround && (ep.upperLanding ? feet.x === ep.goal.x && feet.z === ep.goal.z && feet.y === ep.goal.y : feet.y >= ep.origin.y + 2)) return finish('out')
    if (ep.goal) return true
    const g = galleryExit(bot, ctx, feet)
    if (!g || ep.own >= MAX_OWN) return finish('gallery-changed')
    if (g.cut) return dig(bot, ctx, ep, g.cut, 'own')
    ep.upperLanding = g.stair
    return walk(g.x, g.y, g.z)
  }
  if (ep.stepped) {
    const u = ep.up
    const landed = feet.x === u.x && feet.z === u.z && bot.entity.onGround && Math.abs(bot.entity.position.y - u.h) <= 0.07
    return finish(landed ? 'out' : 'stalled-walk')
  }
  if (ep.collect && collect(bot, ep, feet, walk)) return true
  if (ep.mode === 'down') {
    const hole = ep.cells.at(-1)
    // Require a descent before another cut, even if the worker edged onto the rim.
    if (flat && ep.downDigs && hole && feet.y > hole.y) {
      return stalled() ? finish('stalled-drop') : true
    }
    return runDown(bot, ctx, ep, feet, finish)
  }
  if (ep.up) { if (ep.failed) { ep.failed = false; ep.up = null } else return runUp(bot, ctx, ep, feet, walk, finish, fail) }
  if (ep.failed) { ep.failed = false; return nextDir('dig-error') }
  if (!ep.dirs.length) return fail('refused:no-door')
  const d = ep.dirs[ep.di]
  if (ep.k > LAYERS) return nextDir('layers')
  const o = ep.origin
  const x = o.x + ep.k * d.dx, y = o.y, z = o.z + ep.k * d.dz
  if (!layerSafe(bot, x, y, z, d.dx, d.dz)) return nextDir('unsafe')
  const low = at(bot, x, y, z)
  const high = at(bot, x, y + 1, z)
  // Open headroom first. Water can flow across the new footing on
  // the next server tick, but the body can still stand and breathe.
  const block = ep.bank ? [high, low].find(b => !air(b) && !(b === low && b?.name === 'water'))
    : [low, high].find(b => !air(b))
  if (!block) {
    if (!ep.bank && !outside(bot, x, y, z)) { ep.k++; return true }
    if (feet.x === x && feet.y === y && feet.z === z) return finish('out')
    return walk(x, y, z)
  }
  const why = breakable(bot, ctx, block)
  if (!OK(why)) return nextDir('refused:' + why)
  if (why === 'own' && ep.own >= MAX_OWN) return fail('refused:budget')
  const p = bot.entity.position
  if (Math.hypot(p.x - x - 0.5, p.z - z - 0.5) > REACH) return walk(x - d.dx, y, z - d.dz)
  return dig(bot, ctx, ep, block, why)
}

// A broken container spills its items: walk over each drop near it first.
function collect(bot, ep, feet, walk) {
  const { c, until } = ep.collect
  const drops = Object.values(bot.entities || {}).filter((e) => e && e.name === 'item' && e.position &&
    Math.abs(e.position.x - c.x - 0.5) <= 3 && Math.abs(e.position.z - c.z - 0.5) <= 3 && Math.abs(e.position.y - c.y) <= 3)
  if (!drops.length || Date.now() > until) { ep.collect = null; return false }
  const d = drops[0].position
  const x = Math.floor(d.x), y = Math.floor(d.y), z = Math.floor(d.z)
  if (feet.x === x && feet.z === z) return true // standing on it: the server hands it over
  return walk(x, y, z)
}

// Dig the floor cell by cell until a walkable exit opens around the feet.
function runDown(bot, ctx, ep, feet, finish) {
  if (ep.failed) { ep.failed = false; return finish('refused:down-dig-error') }
  if (bot.entity.onGround === false) return true // still falling
  if (ep.downDigs > 0 && flood(bot, feet, null, TRAP_R).escaped) return finish('out')
  if (ep.downDigs >= DOWN_MAX) return finish('refused:down-max')
  const d = planDown(bot, ctx, feet)
  if (d.no) return ep.downDigs > 0 && d.no === 'no-floor' ? true : finish('refused:down-' + d.no)
  if (d.why === 'own' && ep.own >= MAX_OWN) return finish('refused:budget')
  ep.downDigs++
  return dig(bot, ctx, ep, d.block, d.why)
}

function dig(bot, ctx, ep, block, why) {
  ep.digging = true
  const c = block.position
  void (async () => {
    try {
      const tool = bot.pathfinder && bot.pathfinder.bestHarvestTool && bot.pathfinder.bestHarvestTool(block)
      if (tool) await bot.equip(tool, 'hand')
      if (ep.mode === 'shelf' && (sessions.get(ctx)?.ep !== ep || ctx.paused ||
          !shelfExit(bot, ctx, bot.entity.position.floored()))) throw new Error('shelf changed')
      if (ep.mode === 'gallery') {
        const live = galleryExit(bot, ctx, ep.origin)?.cut?.position
        if (sessions.get(ctx)?.ep !== ep || ctx.paused || live?.x !== c.x || live.y !== c.y || live.z !== c.z) throw new Error('gallery changed')
        ctx.galleryCut = c
      }
      let pending
      const clear = ctx.castleClear
      if (ep.mode === 'shelf') ctx.castleClear = true
      try { pending = bot.dig(block) } finally {
        if (ep.mode === 'gallery') delete ctx.galleryCut
        if (ep.mode === 'shelf') ctx.castleClear = clear
      }
      await pending
      // Under a roof the ordinary sky-open dig observer misses these.
      // Keep the original material for the repair after leaving the hole.
      // The surveyed shelf cap is temporary scaffold, not damaged terrain.
      if (ep.mode !== 'shelf' && why !== 'own' && /^(farmland|dirt|grass_block|stone|cobblestone|andesite|diorite|granite|tuff|deepslate|cobbled_deepslate|deepslate_tiles)$/.test(block.name)) {
        require('./scars').add(ctx, { x: c.x, y: c.y, z: c.z }, block.name, bot.game?.dimension, 'escape', Date.now())
      }
      ep.cells.push(c)
      recoverNote(ctx, why === 'own' ? 'dugPlan' : 'dugOther')
      if (why === 'keep' || why === 'foreign') log(`enclosed escape broke ${why} ${block.name} at ${c.x},${c.y},${c.z}`)
      if (why === 'keep' && /chest|barrel|shulker_box|furnace|smoker|hopper|dispenser|dropper/.test(block.name)) ep.collect = { c, until: Date.now() + COLLECT_MS }
      if (why === 'own') {
        ep.own++
        relay(ctx, block)
        log(`enclosed escape broke own ${block.name} at ${c.x},${c.y},${c.z} (re-lay)`)
      }
    } catch (_) { ep.failed = true } finally { ep.digging = false }
  })()
  return true
}

// A crop bed is 1/16 below the pillar. If the exact block goal fails,
// sneak across the shared edge once without jumping or breaking the crop.
// A shallow swimmer can also rise against that edge without a pillar.
// Release jump on leaving water, before the next grounded jump.
function farmStep(bot, ctx, ep, feet, swim = false) {
  const u = ep.up
  if (!u || ep.stepped || !bot.pathfinder || (!swim && ((!ep.edge && !ep.goal) || bot.pathfinder.goal !== ep.goal)) ||
      typeof bot.lookAt !== 'function' || typeof bot.setControlState !== 'function' ||
      Math.abs(feet.x - u.x) + Math.abs(feet.z - u.z) !== 1) return false
  const safe = () => {
    const p = bot.entity.position
    const floor = at(bot, feet.x, u.h - 1, feet.z)
    // Farmland is 1/16 low. Keep the drop below half a block.
    let ready
    if (ep.edge) {
      // The centre may clear the current before reaching the bed.
      // Require a visible water catch within three blocks throughout.
      const below = at(bot, feet.x, u.h - 2, feet.z)?.name
      ready = (bot.entity.isInWater || ep.crossing) && !bot.entity.onGround &&
        p.y >= u.h && p.y < u.h + 7 / 16 && floor?.name === 'air' &&
        at(bot, feet.x, u.h, feet.z)?.name === 'air' &&
        (below === 'water' || (below === 'air' && at(bot, feet.x, u.h - 3, feet.z)?.name === 'water'))
    } else ready = swim
      ? bot.entity.isInWater && floor?.name === 'water' && p.y >= u.h - 1 && p.y < u.h &&
        at(bot, feet.x, u.h, feet.z)?.name === 'air' && at(bot, feet.x, u.h + 1, feet.z)?.name === 'air'
      : bot.entity.onGround && p.y === u.h && ['dirt', 'cobblestone'].includes(floor?.name)
    return ready && sessions.get(ctx)?.ep === ep &&
      Math.floor(p.x) === feet.x && Math.floor(p.z) === feet.z &&
      at(bot, u.x, u.h - 1, u.z)?.name === 'farmland' &&
      ['air', 'wheat', 'potatoes', 'carrots', 'beetroots'].includes(at(bot, u.x, u.h, u.z)?.name) &&
      at(bot, u.x, u.h + 1, u.z)?.name === 'air'
  }
  if (!safe() || Object.values(bot.controlState || {}).some(Boolean)) return false
  if (swim && bot.pathfinder.goal && bot.pathfinder.goal !== ep.rec.initialGoal) return false
  ep.stepped = true
  bot.pathfinder.setGoal(null)
  const key = ep.edge ? null : swim ? 'jump' : 'sneak'
  const target = new Vec3(u.x + 0.5, u.h + 1.6, u.z + 0.5)
  ;(async () => {
    await bot.lookAt(target, true)
    if (!safe() || bot.pathfinder.goal || Object.values(bot.controlState || {}).some(Boolean)) return
    try {
      log(`enclosed farm step to=${u.x},${u.h},${u.z} swim=${swim} edge=${!!ep.edge}`)
      if (ep.edge) ep.crossing = true
      if (key) bot.setControlState(key, true)
      bot.setControlState('forward', true)
      const until = Date.now() + 850
      while (safe() && !bot.pathfinder.goal && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
    } finally {
      bot.setControlState('forward', false)
      if (key) bot.setControlState(key, false)
    }
  })().catch(() => {}) // the next tick releases the failed walk
  return true
}

// Pillar to the chosen column top, then step onto it; any failure falls back
// to the doorway leg (ep.up = null).
function runUp(bot, ctx, ep, feet, walk, finish, fail) {
  const u = ep.up
  const drop = (why) => {
    log(`enclosed escape up stop=${why}`)
    if (ctx.recovery === ep.rec) ctx.recovery = null
    ep.up = null
    ep.origin = feet
    return ep.dirs.length ? true : fail('refused:up-' + why)
  }
  if (feet.x === u.x && feet.z === u.z) {
    if (feet.y >= u.h) return finish('out')
    if (bot.entity.onGround && Math.abs(bot.entity.position.y - u.h) <= 0.07 &&
        at(bot, u.x, u.h - 1, u.z)?.name === 'farmland') return finish('out')
  }
  if (feet.y >= u.h) return walk(u.x, u.h, u.z)
  const head = at(bot, feet.x, feet.y + 2, feet.z)
  if (!air(head)) {
    const why = breakable(bot, ctx, head)
    if (!OK(why)) return drop('head-' + why)
    if (why === 'own' && ep.own >= MAX_OWN) return drop('budget')
    return dig(bot, ctx, ep, head, why)
  }
  ctx.recovery = ep.rec
  const r = module.exports.pillar(bot, ctx)
  // A missed jump otherwise costs a full enclosure cooldown on a protected wall.
  const trench = ctx.castle?.phase === 'complete' && u.c === 0 && u.h === feet.y + 2 &&
    at(bot, u.x, u.h - 1, u.z)?.name === 'grass_block' && air(at(bot, u.x, feet.y, u.z))
  if (trench && r === 'failed:place-error') {
    const err = ep.rec.st?.placeErr || ''
    const kind = /protect|guard|refus/i.test(err) ? 'guard' : /timeout|timed.out/i.test(err) ? 'timeout' :
      /equip|held|hand/i.test(err) ? 'equip' : /intersect|collision/i.test(err) ? 'collision' : 'other'
    log(`enclosed trench placement failure=${kind}`)
    if (kind === 'guard') return drop('place-error')
  }
  if (r === 'failed:place-error' && !ep.retriedPlacement && (ctx.step === 'castle' || (trench && ctx.step === 'rest')) &&
      ctx.castle?.fleetProject && (ctx.castle.phase === 'prep' || trench) && ctx.castle.blueprintVersion === 200006) {
    ep.retriedPlacement = true
    ep.rec.st = null
    log('enclosed escape up retry=place-error')
    return true
  }
  if (r === 'done') { ep.rec.st = null; return true }
  if (r === 'failed:no-apex') {
    // Invalidate the armed placement timer before the body rises in water.
    ep.rec.st = null
    if (farmStep(bot, ctx, ep, feet, true)) return true
  }
  if (String(r).startsWith('failed')) return drop(r.slice(7))
  return true
}

// The five-minute dig permission outlives the escape itself. Only a
// running episode gets a brief head start over optional stall choices.
function starting(ctx, now) {
  const ep = sessions.get(ctx)?.ep
  return !!ep && now >= ep.start && now - ep.start < 15000
}

// A stall-chooser pick (task.js genericTick) ends the episode.
function reset(ctx) { sessions.delete(ctx); ctx.enclosedUntil = 0 }
function suspendTemporaryEgress(bot, ctx) {
  shaftEgress.suspend(bot, ctx)
  temporaryEgress.suspend(bot, ctx)
}
// A failed prep bank walk must count toward the same enclosure detector
// as other walks, or a trapped builder cycles through every known chest.
function blockedPrepBank(bot, ctx) {
  const trip = ctx.capacityBank
  return ctx.step === 'stockpile' && ctx.lastPathStatus === 'noPath' && !!trip?.hold?.prepFull &&
    !!trip.goal && trip.goal === bot.pathfinder?.goal
}

module.exports = { tick, blockedPrepBank, reset, starting, safeStay, suspendTemporaryEgress, quarryHeld: temporaryEgress.held, shaftPriority: shaftEgress.priority,
  stuckDeny, stuckCost, pickExit, pickExits, trapsSelf, WINDOW_MS, DISTINCT, LAYERS, MAX_OWN }
// Late require: recover pulls in much of the behaviour tree.
module.exports.pillar = (bot, ctx) => require('./behaviours/recover').pillarUpRun(bot, ctx)
