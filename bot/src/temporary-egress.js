'use strict'

const fs = require('node:fs')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { fileFor, worldKey } = require('./memory-location')
const { stepGen } = require('./step')
const { countItems } = require('./perception')
const { denyReason } = require('./behaviours/util')
const { ordinaryStorageWork } = require('./behaviours/packroom')
const flat = require('./behaviours/flat')
const castle = require('./castle')
const body = require('./body')

// Only plain cubes that place back as the same single block state. Stone
// may drop cobblestone: the restoration items must already be in the pack.
const CUBES = new Set(['stone', 'andesite', 'diorite', 'granite', 'deepslate', 'cobblestone', 'cobbled_deepslate', 'tuff', 'calcite'])
const AIR = new Set(['air', 'cave_air', 'void_air'])
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const RANGE = 8
const SCAN = 2 * RANGE + 2
const RETURN_MS = 180000
const RETRY_MS = 30000
const CHUNK_RETRY_MS = 2000
const WALK_MS = 12000
const quarry = new WeakMap()
const sessions = new WeakMap()

function identity(bot) {
  const world = worldKey(bot)
  const dimension = bot.game?.dimension
  if (!world || typeof dimension !== 'string' || !dimension) return null
  return JSON.stringify([process.env.LEVEL || '', world, dimension])
}
const key = (p) => `${p.x},${p.y},${p.z}`
const shift = (p, x = 0, y = 0, z = 0) => new Vec3(p.x + x, p.y + y, p.z + z)
const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z
const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z)
const cell = (p) => !!p && [p.x, p.y, p.z].every(Number.isSafeInteger)

function feet(bot) {
  const p = bot.entity?.position
  if (p && [p.x, p.y, p.z].every(Number.isFinite)) return new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
}
function at(bot, p) { try { return bot.blockAt(shift(p)) } catch (_) { return null } }
function air(block) { return AIR.has(block?.name) }
function solid(block) { return block?.boundingBox === 'block' && (CUBES.has(block.name) || block.name === 'dirt' || block.name === 'bedrock') }
function original(bot, c, b = at(bot, c)) { return b?.name === c.name && b.stateId === c.state }

function noteQuarry(bot, ctx, now = Date.now()) {
  const from = feet(bot)
  const world = identity(bot)
  if (from && world) quarry.set(ctx, { from, world, project: ctx.castle, until: now + RETURN_MS })
}

function isQuarryReturn(bot, ctx, now) {
  const q = quarry.get(ctx)
  const p = feet(bot)
  if (!q || !p || q.project !== ctx.castle || q.world !== identity(bot) || distance(q.from, p) > RANGE) return false
  return q.hold || now <= q.until
}

function walkable(bot, p) {
  return air(at(bot, p)) && air(at(bot, shift(p, 0, 1))) && solid(at(bot, shift(p, 0, -1)))
}

// Search only same-level steps with full headroom and firm floor. Each
// edge can become a real adjacent no-dig waypoint. Unknown reads add no edge.
function routes(bot, start, radius, ignore = null, steps = [0]) {
  const parents = new Map()
  if (!walkable(bot, start)) return parents
  const pending = [start]
  parents.set(key(start), { p: start, parent: null })
  for (const p of pending) {
    for (const [dx, dz] of DIRS) {
      for (const dy of steps) {
        const n = shift(p, dx, dy, dz)
        const k = key(n)
        if (distance(start, n) > radius || parents.has(k) || (n.x === ignore?.x && n.z === ignore?.z) || !walkable(bot, n)) continue
        if (dy && !air(at(bot, shift(dy > 0 ? p : n, 0, 2)))) continue
        parents.set(k, { p: n, parent: p })
        pending.push(n)
      }
    }
  }
  return parents
}

// Baritone can stop a quarter block inside its goal. One extra step on
// the far side keeps the bot's hitbox clear of the doorway being closed.
function repairStance(far, wall) { return shift(far, far.x - wall.x, 0, far.z - wall.z) }

function routeOut(bot, far, near, wall, inside) {
  const outer = routes(bot, far, SCAN, wall)
  return outer.has(key(repairStance(far, wall))) && !outer.has(key(near)) &&
    [...outer.values()].some(({ p }) => distance(p, near) > RANGE && !inside.has(key(p)))
}

function occupied(bot, p) {
  return flat.threatenedSelf(bot, p.x, p.y, p.z) || flat.threatenedByPlayer(bot, p.x, p.y, p.z) || flat.cellOccupiedByMob(bot, p.x, p.y, p.z)
}

function clearEstate(bot, ctx, block) {
  // Temporary works use the ordinary protection, without legacy enclosed
  // exceptions. A fleet footprint may also contain approved permanent cuts.
  if (castle.anyCastle(ctx, (st) => castle.inFootprint(st, block.position))) return false
  return denyReason(bot, block, { ...ctx, recovery: null, castleClear: false, castleSill: false }) === null
}

function stableWall(bot, wall) {
  if (!solid(at(bot, shift(wall, 0, -1)))) return false
  // A fluid, falling block or attachment beside the opening can change
  // without its own dig. Plain air and natural cubes have no such side effect.
  const neighbours = [shift(wall, 0, 2)]
  for (const [dx, dz] of DIRS) for (const y of [0, 1]) neighbours.push(shift(wall, dx, y, dz))
  return neighbours.every((p) => {
    const b = at(bot, p)
    return air(b) || solid(b)
  })
}

function reserved(bot, cells) {
  return cells.every((c) => countItems(bot, (name) => name === c.name) >= cells.filter((other) => other.name === c.name).length)
}

function toolFor(bot, block) {
  const tool = bot.pathfinder?.bestHarvestTool?.(block)
  return tool && /_pickaxe$/.test(tool.name) ? tool : null
}

function exactPlaceable(bot, c) {
  return bot.registry?.blocksByName?.[c.name]?.defaultState === c.state && !!bot.registry?.itemsByName?.[c.name]
}

function canOpen(bot, ctx, c, block) {
  return original(bot, c, block) && !occupied(bot, c) && clearEstate(bot, ctx, block) && !!toolFor(bot, block)
}

function candidate(bot, ctx, from) {
  const inside = routes(bot, from, RANGE + 1)
  if ([...inside.values()].some(({ p }) => distance(from, p) > RANGE)) return null
  for (const { p: near } of inside.values()) {
    for (const [dx, dz] of DIRS) {
      const wall = shift(near, dx, 0, dz)
      const far = shift(wall, dx, 0, dz)
      const slots = [wall, shift(wall, 0, 1)]
      const blocks = slots.map((p) => at(bot, p))
      if (!blocks.every((b) => air(b) || (CUBES.has(b?.name) && b.boundingBox === 'block' && Number.isSafeInteger(b.stateId) &&
        exactPlaceable(bot, { name: b.name, state: b.stateId })))) continue
      const cells = slots.flatMap((p, i) => air(blocks[i]) ? [] : [{ x: p.x, y: p.y, z: p.z, name: blocks[i].name, state: blocks[i].stateId, stage: 'planned' }])
      // The top face of the solid floor is the lower reference and then
      // the restored lower cube is the upper reference. A head-only opening
      // has no lower reference and is deliberately left alone.
      if (!cells.length || cells[0].y !== wall.y || !reserved(bot, cells) || !stableWall(bot, wall)) continue
      if (!cells.every((c) => canOpen(bot, ctx, c, at(bot, c))) || !routeOut(bot, far, near, wall, inside)) continue
      return { near, far, wall, cells }
    }
  }
  return null
}

function validJob(job) {
  if (!job || job.v !== 1 || typeof job.world !== 'string' || ![job.near, job.far, job.wall].every(cell) ||
    job.wall.y !== job.near.y || job.wall.y !== job.far.y || distance(job.wall, job.near) !== 1 ||
    distance(job.wall, job.far) !== 1 || job.near.x + job.far.x !== 2 * job.wall.x || job.near.z + job.far.z !== 2 * job.wall.z || !Array.isArray(job.cells) ||
    !job.cells.length || job.cells.length > 2) return false
  return job.cells.every((c, i) => cell(c) && c.x === job.wall.x && c.z === job.wall.z && c.y === job.wall.y + i &&
    CUBES.has(c.name) && Number.isSafeInteger(c.state) && ['planned', 'cutting', 'open', 'restored', 'conflict'].includes(c.stage))
}

function getSession(bot, ctx) {
  let s = sessions.get(ctx)
  if (!s) {
    s = { file: fileFor(process.env, bot.username) + '.quarry-egress', job: null }
    try {
      const job = JSON.parse(fs.readFileSync(s.file, 'utf8'))
      if (!validJob(job)) throw new Error('invalid repair record')
      s.job = job
    } catch (e) {
      if (e.code !== 'ENOENT') { s.error = true; console.log('quarry egress held: unreadable repair record') }
    }
    sessions.set(ctx, s)
  }
  return s
}

function save(s, job) {
  try {
    if (job) {
      const tmp = `${s.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(job), { flush: true, mode: 0o600 })
      fs.renameSync(tmp, s.file)
    } else fs.unlinkSync(s.file)
    s.job = job
    return true
  } catch (e) {
    if (!job && e.code === 'ENOENT') { s.job = null; return true }
    s.error = true
    console.log(`quarry egress held: repair record write failed (${e.code || 'unknown'})`)
    return false
  }
}

function mark(s, c, stage) {
  return save(s, { ...s.job, cells: s.job.cells.map((p) => same(p, c) ? { ...p, stage } : p) })
}

function allowed(ctx) {
  return ordinaryStorageWork(ctx) && !ctx.retreat && !ctx.inShelter && !(ctx.home?.ownerRequestedBuild && !ctx.home.built)
}

function clearWalk(bot, ctx) {
  if (!ctx.temporaryEgressGoal) return
  if (ctx.temporaryEgressGoal === bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
  ctx.temporaryEgressGoal = null
}

function suspend(bot, ctx) {
  const s = sessions.get(ctx)
  if (!s?.active) return
  s.active = false
  s.cut = false // after an interruption, only repair confirmed openings
  clearWalk(bot, ctx)
  if (s.digging) bot.stopDigging?.()
}

// Move one known adjacent step at a time, retaining the no-break/no-place
// lease while that exact goal is live. A stalled waypoint yields without
// dropping the repair record or authorizing another opening.
function walk(bot, ctx, s, from, to, now) {
  const path = routes(bot, from, SCAN)
  let node = path.get(key(to))
  if (!node) return false
  while (node.parent && !same(node.parent, from)) node = path.get(key(node.parent))
  if (!node.parent) return false
  const p = node.p
  const old = ctx.temporaryEgressGoal
  if (old === bot.pathfinder.goal && same(old, p)) return now < s.walkUntil
  const goal = new goals.GoalBlock(p.x, p.y, p.z)
  ctx.temporaryEgressGoal = goal
  ctx.lastGoalKey = 'quarry-egress-walk'
  s.walkUntil = now + WALK_MS
  body.claimBody(bot, ctx, ctx.body?.owner || 'work', { egressWalk: true })
  bot.pathfinder.setGoal(goal)
  return true
}

function hold(bot, ctx, s, now, reason, retryMs = RETRY_MS) {
  clearWalk(bot, ctx)
  s.retryAt = now + retryMs
  if (s.reason !== reason) console.log(`quarry egress held: ${reason}`)
  s.reason = reason
  return true
}

function dig(bot, ctx, s, c, now) {
  const block = at(bot, c)
  const tool = toolFor(bot, block)
  const job = s.job
  const canDig = () => s.active && s.cut && allowed(ctx) && s.gen === stepGen(ctx) && s.project === ctx.castle &&
    s.job.world === identity(bot) && same(feet(bot), job.near) && stableWall(bot, job.wall) &&
    reserved(bot, s.job.cells.filter((p) => p.stage !== 'restored')) && canOpen(bot, ctx, c, at(bot, c)) &&
    routeOut(bot, job.far, job.near, job.wall, routes(bot, job.near, RANGE, job.wall))
  if (!tool || !canDig()) { s.cut = false; return hold(bot, ctx, s, now, 'opening changed') }
  s.digging = s.busy = true
  ctx.lastGoalKey = 'quarry-egress-dig'
  void (async () => {
    try {
      await bot.equip(tool, 'hand')
      const equipped = () => /_pickaxe$/.test(bot.heldItem?.name || '') && canDig()
      if (!equipped()) return
      const face = new Vec3(job.near.x - c.x, 0, job.near.z - c.z)
      await bot.dig(block, undefined, face, equipped, {
        expectedStateId: c.state, dimension: bot.game.dimension,
        consume: () => equipped() && mark(s, c, 'cutting'),
      })
      if (identity(bot) === job.world && air(at(bot, c)) && mark(s, c, 'open')) console.log(`quarry egress opened ${key(c)}`)
    } catch (_) { s.cut = false }
    finally { s.digging = s.busy = false }
  })()
  return true
}

function place(bot, ctx, s, c, side, now) {
  const job = s.job
  const ref = at(bot, shift(c, 0, -1))
  const item = bot.inventory.items().find((it) => it.name === c.name)
  const other = same(side, job.near) ? job.far : job.near
  const gen = stepGen(ctx)
  const visitors = () => {
    const peers = Object.values(bot.players || {}).filter((p) => p?.entity !== bot.entity)
      .map((p) => feet(p || {})).filter((p) => p && distance(other, p) <= SCAN)
    if (!peers.length) return false
    const pocket = routes(bot, other, SCAN, job.wall, [0, 1, -1])
    return peers.some((p) => pocket.has(key(p)))
  }
  const repairReady = () => s.active && allowed(ctx) && job.world === identity(bot) && same(feet(bot), side) &&
    stepGen(ctx) === gen && air(at(bot, c)) && !occupied(bot, c) && exactPlaceable(bot, c) &&
    solid(ref) && ref.stateId === at(bot, ref.position)?.stateId && stableWall(bot, job.wall) &&
    clearEstate(bot, ctx, { name: c.name, position: shift(c) }) && !visitors()
  if (!item || !repairReady()) return hold(bot, ctx, s, now, 'repair cell or stance unavailable')
  s.busy = true
  void (async () => {
    try {
      await bot.equip(item, 'hand')
      const canPlace = () => bot.heldItem?.name === c.name && repairReady()
      if (!canPlace()) return
      await bot.placeBlock(ref, new Vec3(0, 1, 0), { canPlace })
      // V2 placement resolves only on a server block.update. Reconcile a
      // lost reply from the loaded world on a later tick, not this flight.
      if (identity(bot) === job.world && original(bot, c) && mark(s, c, 'restored')) {
        console.log(`quarry egress replaced ${key(c)}`)
        return
      }
      s.retryAt = Date.now() + RETRY_MS
    } catch (_) { s.retryAt = Date.now() + RETRY_MS }
    finally {
      s.busy = false
    }
  })()
  return true
}

function maintain(bot, ctx, now) {
  if (process.env.BOT_BODY !== 'baritone' || !bot.entity?.position || !bot.game?.dimension) return null
  const s = getSession(bot, ctx)
  if (!s.job) return null
  if (!allowed(ctx) || s.job.world !== identity(bot)) { suspend(bot, ctx); return false }
  s.active = true
  const from = feet(bot)
  const job = s.job
  if (!from || ![job.near, job.far].some((p) => distance(p, from) <= SCAN)) return false
  if (s.error || s.busy || now < (s.retryAt || 0)) return true
  if (s.gen !== stepGen(ctx) || s.project !== ctx.castle) s.cut = false
  for (const c of job.cells) {
    if (c.stage === 'conflict') continue
    const b = at(bot, c)
    if (!b) return hold(bot, ctx, s, now, 'repair cell unreadable', CHUNK_RETRY_MS)
    if (c.stage === 'cutting' || (c.stage === 'open' && !air(b))) {
      mark(s, c, original(bot, c, b) ? 'restored' : 'conflict')
      s.cut = false
      return true
    }
  }
  const next = job.cells.findLast((c) => c.stage === 'planned')
  if (s.cut && next) {
    if (!same(from, job.near)) return walk(bot, ctx, s, from, job.near, now) || hold(bot, ctx, s, now, 'entry route unavailable')
    clearWalk(bot, ctx)
    return dig(bot, ctx, s, next, now)
  }
  const opened = job.cells.filter((c) => c.stage === 'open')
  if (!opened.length) {
    if (job.cells.some((c) => c.stage === 'conflict')) return hold(bot, ctx, s, now, 'repair conflict needs resolution')
    clearWalk(bot, ctx)
    if (save(s, null)) {
      if (job.cells.some((c) => c.stage === 'restored')) { quarry.delete(ctx); console.log('quarry egress restored') }
      else return hold(bot, ctx, s, now, 'opening not made')
    }
    return true
  }
  const pocket = routes(bot, job.near, SCAN, job.wall)
  const exit = walkable(bot, job.wall) && routeOut(bot, job.far, job.near, job.wall, pocket)
  const outer = exit || routes(bot, from, SCAN, job.wall).has(key(job.far))
  const side = outer ? repairStance(job.far, job.wall) : job.near
  if (!same(from, side)) return walk(bot, ctx, s, from, side, now) || hold(bot, ctx, s, now, 'repair route unavailable')
  clearWalk(bot, ctx)
  return place(bot, ctx, s, opened[0], side, now)
}

function start(bot, ctx, now) {
  const q = quarry.get(ctx)
  q.hold = true
  const s = getSession(bot, ctx)
  if (!allowed(ctx) || s.job) return false
  if (s.error || now < (s.retryAt || 0)) return false
  if (!bot.supportsGuardedDig) { hold(bot, ctx, s, now, 'checked dig unavailable'); return false }
  const plan = candidate(bot, ctx, feet(bot))
  if (!plan) { hold(bot, ctx, s, now, 'no verified reversible outlet'); return false }
  if (!save(s, { v: 1, world: q.world, ...plan })) return false
  s.cut = true
  s.gen = stepGen(ctx)
  s.project = ctx.castle
  return maintain(bot, ctx, now)
}

function retry(bot, ctx, now) {
  if (quarry.get(ctx)?.hold && isQuarryReturn(bot, ctx, now)) return start(bot, ctx, now)
  return null
}

function held(bot, ctx, now = Date.now()) {
  return !!quarry.get(ctx)?.hold && allowed(ctx) && isQuarryReturn(bot, ctx, now)
}

module.exports = { noteQuarry, isQuarryReturn, start, retry, maintain, suspend, held }
