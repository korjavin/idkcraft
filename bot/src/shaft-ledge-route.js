'use strict'

const { terrain: T } = require('./temporary-egress')

const FILE = '.shelter-ledge-egress'
const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const MAX_AIDS = 4
const MAX_STANDS = 18
const MAX_OUTSIDE = 32
const cell = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)
const stand = p => cell(p) && Number.isSafeInteger(p.floor)
const adjacent = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z) === 1 && Math.abs(a.y - b.y) <= 1
const liftCell = (base, y) => T.shift(base, 0, y)
const known = (bot, p) => T.at(bot, p)?.stateId
const id = (bot, name) => bot.registry?.blocksByName?.[name]?.defaultState
const exactAir = (bot, p) => {
  const air = id(bot, 'air')
  return Number.isSafeInteger(air) && air === known(bot, p)
}

function* groundedPaths(bot, first, limit, accepts) {
  const queue = [[first]]
  const seen = new Set([T.key(first)])
  for (const path of queue) {
    yield path
    const here = path.at(-1)
    if (path.length >= 8) continue
    for (const [dx, dz] of STEPS) for (const dy of [0, -1, 1]) {
      const p = T.shift(here, dx, dy, dz)
      const k = T.key(p)
      if (seen.has(k) || queue.length >= limit) continue
      const next = T.stance(bot, p)
      if (!next || !T.stepClear(bot, here, next) || T.routeObstruction(bot, [here, next]) || !accepts(next, here, path)) continue
      seen.add(k)
      queue.push([...path, next])
    }
  }
}

function* climbs(bot, walk, max, sky, unclaimed) {
  const base = walk.at(-1)
  for (let rise = 1; rise <= max && rise <= 3; rise++) {
    if (![0, 1, 2].every(n => exactAir(bot, liftCell(base, rise - 1 + n))) || !unclaimed(liftCell(base, rise - 1))) break
    const top = liftCell(base, rise)
    for (const [dx, dz] of STEPS) {
      const land = T.stance(bot, T.shift(top, dx, 1, dz))
      if (land && T.stepClear(bot, top, land) && !T.routeObstruction(bot, [land]) && sky(land)) yield { walk, rise, land }
    }
  }
}

function continuation(bot, start, grade, outdoors) {
  for (const path of groundedPaths(bot, start, MAX_OUTSIDE, outdoors)) {
    if (path.length >= 4 && path.at(-1).y >= grade) return path
  }
  return null
}

function operations(legs) {
  const moves = []
  for (const { walk, rise, land } of legs) {
    const base = walk.at(-1)
    for (let i = 1; i < walk.length; i++) moves.push({ op: 'walk', from: walk[i - 1], to: walk[i] })
    for (let i = 0; i < rise; i++) {
      moves.push({ op: 'place', from: i ? liftCell(base, i) : base, p: liftCell(base, i) })
      if (i) moves.push({ op: 'clear', from: liftCell(base, i + 1), p: liftCell(base, i - 1) })
    }
    moves.push({ op: 'walk', from: liftCell(base, rise), to: land })
    moves.push({ op: 'clear', from: land, p: liftCell(base, rise - 1) })
  }
  return moves
}

function witnesses(ops, exit) {
  const cells = new Map()
  const add = p => cells.set(T.key(p), p)
  const pose = p => { add(T.shift(p, 0, -1)); add(p); add(T.shift(p, 0, 1)) }
  for (const o of ops) {
    pose(o.from)
    if (o.op === 'walk') {
      pose(o.to)
      if (o.from.y !== o.to.y) add(T.shift(o.from.y < o.to.y ? o.from : o.to, 0, 2))
    } else {
      add(o.p)
      if (o.op === 'place') add(T.shift(o.p, 0, 2))
    }
  }
  for (const [i, p] of exit.entries()) {
    pose(p)
    const to = exit[i + 1]
    if (to && p.y !== to.y) add(T.shift(p.y < to.y ? p : to, 0, 2))
  }
  return cells
}

function makeJob(bot, ctx, legs, exit) {
  const ops = operations(legs)
  const map = witnesses(ops, exit)
  const baseline = [...map.values()].map(p => ({ ...p, state: known(bot, p) }))
  const j = { v: 1, owner: bot.username, world: T.identity(bot), project: ctx.castle.fleetId, legs, exit, baseline, next: 0, pending: null }
  return valid(bot, j) ? j : null
}

// Each search slice advances from actually walkable dry ground. Every
// proposed rise is through original air and makes one verified up-step to
// sky. A second rise is considered only when the first landing has no
// independent connected surface route at the castle's working grade.
function* plan(bot, ctx, first, clearSky, unclaimed) {
  const start = T.stance(bot, first)
  if (!start || clearSky(bot, start)) return null
  const seenSky = new Map()
  const sky = p => {
    const k = T.key(p)
    if (!seenSky.has(k)) seenSky.set(k, clearSky(bot, p))
    return seenSky.get(k)
  }
  // During grading the planned floor may still be air. Accept a connected
  // daylight exit up to four below it only after gaining at least three.
  const floorY = ctx.castle.site.y
  const grade = ctx.castle.phase === 'prep' ? Math.min(floorY, Math.max(start.y + 3, floorY - 4)) : floorY
  const walks = []
  for (const walk of groundedPaths(bot, start, MAX_STANDS, () => true)) {
    const here = walk.at(-1)
    yield
    // Let normal walking use any already connected known surface.
    if (sky(here) && continuation(bot, here, grade, sky)) return null
    walks.push(walk)
  }
  for (const walk of walks) {
    for (const firstClimb of climbs(bot, walk, MAX_AIDS, sky, unclaimed)) {
      yield
      const floor = firstClimb.walk.at(-1)
      const exterior = p => sky(p) && !(p.x === floor.x && p.z === floor.z)
      const exit = continuation(bot, firstClimb.land, grade, exterior)
      if (exit) return makeJob(bot, ctx, [firstClimb], exit)
      for (const ledge of groundedPaths(bot, firstClimb.land, MAX_STANDS, exterior)) {
        yield
        for (const second of climbs(bot, ledge, MAX_AIDS - firstClimb.rise, sky, unclaimed)) {
          const other = ledge.at(-1)
          if (other.x === floor.x && other.z === floor.z) continue
          const out = continuation(bot, second.land, grade, p => exterior(p) && !(p.x === other.x && p.z === other.z))
          if (out) return makeJob(bot, ctx, [firstClimb, second], out)
        }
      }
    }
  }
  return null
}

function pathShape(path, min = 1) {
  return Array.isArray(path) && path.length >= min && path.length <= 8 && path.every(stand) &&
    path.every((p, i) => !i || adjacent(path[i - 1], p))
}

function valid(bot, j) {
  if (!j || j.v !== 1 || ![j.owner, j.world, j.project].every(s => typeof s === 'string' && s) ||
      !Array.isArray(j.legs) || j.legs.length < 1 || j.legs.length > 2 || !pathShape(j.exit, 4) ||
      !j.legs.every((leg, i) => {
        if (!pathShape(leg?.walk) || !stand(leg.land) || ![1, 2, 3].includes(leg.rise)) return false
        const top = liftCell(leg.walk.at(-1), leg.rise)
        return adjacent(top, leg.land) && leg.land.y === top.y + 1 && (!i || T.same(j.legs[i - 1].land, leg.walk[0]))
      }) || j.legs.reduce((n, leg) => n + leg.rise, 0) > MAX_AIDS || !T.same(j.exit[0], j.legs.at(-1).land)) return false
  const ops = operations(j.legs)
  const map = witnesses(ops, j.exit)
  if (!Array.isArray(j.baseline) || j.baseline.length !== map.size ||
      !j.baseline.every(p => cell(p) && Number.isSafeInteger(p.state) && map.delete(T.key(p)))) return false
  const orig = new Map(j.baseline.map(p => [T.key(p), p.state]))
  const stages = ops.filter(x => x.op === 'place')
  if (new Set(stages.map(x => T.key(x.p))).size !== stages.length ||
      !stages.every(x => orig.get(T.key(x.p)) === id(bot, 'air'))) return false
  if (!Number.isSafeInteger(j.next) || j.next < 0 || j.next > ops.length) return false
  const op = ops[j.next]
  return j.pending === null || (op && op.op !== 'walk' && j.pending.op === op.op &&
    [j.pending.state, j.pending.floor].every(Number.isSafeInteger) &&
    (op.op === 'place' ? j.pending.state === id(bot, 'dirt') : [id(bot, 'dirt'), id(bot, 'grass_block')].includes(j.pending.state)))
}

function owned(ops, next) {
  const cells = new Set()
  for (const o of ops.slice(0, next)) {
    if (o.op === 'place') cells.add(T.key(o.p))
    else if (o.op === 'clear') cells.delete(T.key(o.p))
  }
  return cells
}

function terrain(bot, j, ops) {
  const aids = owned(ops, j.next)
  const dirt = id(bot, 'dirt')
  const grass = id(bot, 'grass_block')
  const op = j.pending && ops[j.next]
  const target = op && T.key(op.p)
  const shaded = new Set(j.legs.filter(({ walk }) => ops.slice(0, j.next + !!j.pending)
    .some(o => o.op === 'place' && T.same(o.p, walk.at(-1)))).map(({ walk }) => T.key(T.shift(walk.at(-1), 0, -1))))
  let observingGrass = false
  for (const p of j.baseline) {
    const k = T.key(p), seen = known(bot, p)
    if (k === target) {
      // Dirt from a dispatched placement, or an already recorded support
      // whose clear was interrupted, can green before the next observation.
      const couldGreen = op.op === 'place' || (aids.has(k) && j.pending.state === dirt)
      if (seen === p.state || seen === j.pending.state || (couldGreen && seen === grass)) continue
      return null
    }
    if (aids.has(k)) {
      if (seen === dirt || seen === grass) continue
      return null
    }
    if (seen === p.state) continue
    if (shaded.has(k) && p.state === grass && seen === dirt) { observingGrass = true; continue }
    return null
  }
  return { aids, observingGrass }
}

function local(j, p) {
  return !!(j && p && j.legs.some(({ walk, land }) => [...walk, land].some(q =>
    Math.abs(q.x - p.x) + Math.abs(q.z - p.z) <= 2 && p.y >= q.y - 1 && p.y <= q.y + MAX_AIDS)))
}

function occupied(bot, j) {
  return Object.values(bot.players || {}).some(player => {
    if (player?.entity === bot.entity || player?.username === bot.username) return false
    return local(j, T.feet({ entity: player?.entity }))
  })
}

module.exports = { FILE, plan, valid, terrain, operations, local, occupied, groundedPaths }
