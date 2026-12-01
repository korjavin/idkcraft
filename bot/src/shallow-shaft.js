'use strict'

const { terrain: T } = require('./temporary-egress')
const record = require('./shaft-egress-record')

const FILE = '.shelter-shallow-egress'
const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const cell = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)
const beside = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z) === 1
const id = (bot, name) => bot.registry?.blocksByName?.[name]?.defaultState
const air = (bot, p) => {
  const b = T.at(bot, p)
  return b?.name === 'air' && b.stateId === id(bot, 'air')
}
const grass = (bot, p) => {
  const b = T.at(bot, p)
  return b?.name === 'grass_block' && b.boundingBox === 'block' && b.stateId === id(bot, 'grass_block')
}

function receipt(bot, j) {
  try {
    const r = record.read(bot, '.shelter-shaft-cap')
    return r?.v === 1 && r.source === 'server-confirmed' && r.owner === bot.username && r.world === T.identity(bot) &&
      r.project === j.project && r.cap?.name === 'dirt' && r.cap.state === id(bot, 'dirt') && T.same(r.cap, j.cap)
  } catch (_) { return false }
}

// The journal describes precisely two editable cells. The ledge is one
// horizontal and one vertical step from the confirmed lift, and the grass
// reference abuts the cap at the same elevation.
function valid(j) {
  if (!(j?.v === 1 && j.shallow === true && j.proof === 'server-confirmed-dirt' && [j.base, j.cap, j.landing, j.exit].every(cell) &&
      j.cap.x === j.base.x && j.cap.z === j.base.z && j.cap.y === j.base.y + 2 &&
      j.cap.name === 'grass_block' && Number.isSafeInteger(j.cap.state) &&
      beside(j.cap, j.landing) && j.landing.y === j.cap.y + 1 && j.landing.floor === j.cap.state &&
      beside(j.cap, j.exit) && j.exit.y === j.cap.y && Number.isSafeInteger(j.exit.floor) &&
      [j.owner, j.world, j.project].every(s => typeof s === 'string' && s.length) && Number.isSafeInteger(j.floor) &&
      typeof j.opened === 'boolean' && Array.isArray(j.pocket) && j.pocket.length === 1 && T.same(j.pocket[0], j.base) &&
      Array.isArray(j.ring) && j.ring.length === 16 && Array.isArray(j.supports) && j.supports.length <= 1 &&
      j.supports.every(y => j.opened && y === j.base.y))) return false
  if (!j.ring.every((p, i) => cell(p) && Number.isSafeInteger(p.state) &&
    T.same(p, T.shift(j.base, STEPS[i % 4][0], Math.floor(i / 4), STEPS[i % 4][1])))) return false
  const p = j.pending
  if (j.observing) return j.opened && !j.supports.length && !p
  if (!p) return true
  if (p.op === 'open') return !j.opened && p.y === j.cap.y
  if (!j.opened) return false
  if (p.op === 'restore') return !j.supports.length && p.y === j.cap.y
  if (p.op === 'clear') return j.supports.length === 1 && p.y === j.base.y && Number.isSafeInteger(p.state)
  return p.op === 'stage' && p.y === j.base.y && !j.supports.length && [p.before, p.placed, p.floor].every(Number.isSafeInteger)
}

function separate(j, old) {
  if (!old || (j.base.x === old.base.x && j.base.z === old.base.z)) return false
  const occupied = [...old.ring, ...old.pocket, old.cap, old.landing, old.exit]
  return !occupied.some(p => T.same(p, j.base) || T.same(p, j.cap))
}

function plan(bot, ctx, old, base, clearSky, unclaimed, sides) {
  if (!base || !bot.entity.onGround || !old || !T.stance(bot, base)) return null
  const cap = T.shift(base, 0, 2)
  const j = { v: 1, shallow: true, proof: 'server-confirmed-dirt', owner: bot.username, world: T.identity(bot), project: ctx.castle.fleetId,
    base, cap: { ...cap, name: 'grass_block', state: id(bot, 'grass_block') }, pocket: [base],
    floor: T.at(bot, T.shift(base, 0, -1))?.stateId, opened: false, supports: [] }
  if (!grass(bot, cap) || !receipt(bot, j) || !separate(j, old) || !unclaimed(bot, ctx, cap) ||
      !clearSky(bot, T.shift(cap, 0, 1)) || !STEPS.every(([x, z]) => T.at(bot, T.shift(base, x, 0, z))?.boundingBox === 'block')) return null
  j.ring = sides(bot, base, cap)
  if (!j.ring) return null
  for (const [dx, dz] of STEPS) {
    const ref = T.shift(cap, dx, 0, dz)
    const source = T.stance(bot, T.shift(ref, 0, 1))
    if (source && grass(bot, ref) && clearSky(bot, source)) { j.landing = source; break }
  }
  if (!j.landing) return null
  for (const [dx, dz] of STEPS) {
    const ledge = T.stance(bot, T.shift(cap, dx, 0, dz))
    if (!ledge || !clearSky(bot, ledge) || T.routeObstruction(bot, [ledge])) continue
    const onward = STEPS.some(([x, z]) => [0, 1, -1].some(y => {
      const p = T.shift(ledge, x, y, z)
      if (p.x === base.x && p.z === base.z) return false
      const next = T.stance(bot, p)
      return next && clearSky(bot, next) && T.stepClear(bot, ledge, next) && !T.routeObstruction(bot, [ledge, next])
    }))
    if (onward) { j.exit = ledge; return valid(j) ? j : null }
  }
  return null
}

function local(j, here, walking = false) {
  return !!(j && !j.observing && here && (T.same(j.exit, here) ||
    (walking && here.x === j.exit.x && here.z === j.exit.z && here.y === j.exit.y - 1) ||
    (here.x === j.base.x && here.z === j.base.z && here.y >= j.base.y && here.y <= j.cap.y)))
}

function footing(bot, j) {
  const b = T.at(bot, T.shift(j.base, 0, -1))
  if (b?.stateId === j.floor) return b.stateId
  // Our opaque lift can shade the original grass into dirt. Only that
  // original foundation may age. Re-observe the grass after sealing.
  if ((j.supports.length || j.clearedLift || j.pending?.op === 'stage') && j.floor === id(bot, 'grass_block') &&
      b?.name === 'dirt' && b.stateId === id(bot, 'dirt')) return b.stateId
  return null
}

function intact(bot, j) {
  if (footing(bot, j) === null || !air(bot, T.shift(j.base, 0, 1))) return false
  const emptyBase = air(bot, j.base)
  if (j.pending?.op === 'stage') {
    if (!emptyBase && T.at(bot, j.base)?.stateId !== id(bot, 'dirt') && !grass(bot, j.base)) return false
  } else if (j.supports.length) {
    if (!(emptyBase && j.pending?.op === 'clear') && liftState(bot, j) === null) return false
  } else if (!emptyBase) return false
  if (j.pending?.op === 'open') return grass(bot, j.cap) || air(bot, j.cap)
  if (j.pending?.op === 'restore') return air(bot, j.cap) || grass(bot, j.cap) || T.at(bot, j.cap)?.stateId === id(bot, 'dirt')
  return j.opened ? air(bot, j.cap) : grass(bot, j.cap)
}

function liftState(bot, j) {
  const b = T.at(bot, j.base)
  if (j.supports[0] !== j.base.y) return null
  if (b?.name === 'dirt' && b.stateId === id(bot, 'dirt')) return b.stateId
  return grass(bot, j.base) && air(bot, T.shift(j.base, 0, 1)) && air(bot, j.cap) &&
    footing(bot, j) !== null ? b.stateId : null
}

module.exports = { FILE, valid, plan, local, receipt, grass, intact, liftState, footing }
