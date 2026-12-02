'use strict'

const { Vec3 } = require('vec3')
const { randomUUID } = require('node:crypto')
const { terrain: T } = require('./temporary-egress')
const { fullBlock } = require('./block-shape')
const { seesFace } = require('./fleet-stone-stance')
const { isOwnPlaced } = require('./behaviours/util')

const FILE = '.shelter-dirt-construction'
const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const top = new Vec3(0, 1, 0)
const dirtId = bot => bot.registry?.blocksByName?.dirt?.defaultState
const airId = bot => bot.registry?.blocksByName?.air?.defaultState
const countDirt = bot => bot.inventory.items().reduce((sum, i) => sum + (i.name === 'dirt' ? i.count : 0), 0)
const cell = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)

function column(j, depth) { return T.shift(j.exit, j.dx, -depth, j.dz) }

function perimeter(j) {
  const rim = column(j, 0), cells = []
  for (let dy = -3; dy <= 0; dy++) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (dx || dz) cells.push(T.shift(rim, dx, dy, dz))
  }
  cells.push(column(j, 4), column(j, 5))
  return cells
}

function valid(bot, j) {
  return j?.v === 1 && typeof j.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(j.id) && typeof j.owner === 'string' && typeof j.world === 'string' &&
    typeof j.project === 'string' && Number.isSafeInteger(j.generation) && j.generation > 0 &&
    cell(j.exit) && directions.some(([dx, dz]) => dx === j.dx && dz === j.dz) &&
    Number.isSafeInteger(j.exit.floor) && Number.isSafeInteger(j.stock) && j.stock >= 4 &&
    Number.isInteger(j.open) && j.open >= 0 && j.open <= 3 && typeof j.capped === 'boolean' &&
    (!j.capped || j.open === 3) && typeof j.restore === 'boolean' &&
    (j.pending === null || (j.pending === 'dig' && !j.restore && !j.capped && j.open < 3) ||
      (j.pending === 'cap' && !j.restore && !j.capped && j.open === 3) ||
      (j.pending === 'uncap' && j.restore && j.capped) || (j.pending === 'fill' && j.restore && !j.capped && j.open > 0)) &&
    Array.isArray(j.original) && j.original.length === 3 &&
    j.original.every(id => Number.isSafeInteger(id) && id === dirtId(bot)) &&
    Array.isArray(j.ring) && j.ring.length === 34 && j.ring.every(Number.isSafeInteger)
}

// Face visible underneath the rim from the exterior, and the opposite
// wall's high side face for a reverse placement from the same footing.
function outsideHit(j, depth, placing) {
  const p = column(j, depth)
  if (placing) return { ref: T.shift(p, j.dx, 0, j.dz), face: new Vec3(-j.dx, 0, -j.dz),
    cursor: new Vec3(0.5 - j.dx / 2, 0.75, 0.5 - j.dz / 2) }
  return { ref: p, face: top, cursor: new Vec3(0.5 + j.dx / 4, 1, 0.5 + j.dz / 4) }
}

function visible(bot, hit) {
  return seesFace(bot, bot.entity.position, hit.ref, hit.face, hit.cursor)
}

function admittedFaces(bot, j) {
  // Forecast only the exact dirt cells we would have removed by this
  // stage. The actual operation uses the live world and eye ray again.
  for (let depth = 1; depth <= 3; depth++) for (const placing of [false, true]) {
    const n = depth - (placing ? 0 : 1)
    const cut = column(j, 0)
    const after = { entity: bot.entity, blockAt: p => p.x === cut.x && p.z === cut.z &&
      p.y < cut.y && p.y >= cut.y - n ? { name: 'air', boundingBox: 'empty' } : bot.blockAt(p) }
    if (!visible(after, outsideHit(j, depth, placing))) return false
  }
  return true
}

function stableRing(bot, j, p) {
  const b = T.at(bot, p)
  return (p.y === j.exit.y ? b?.name === 'air' : (T.solid(b) && fullBlock(b))) ? b.stateId : null
}

function intact(bot, j) {
  if (T.stance(bot, j.exit)?.floor !== j.exit.floor || T.routeObstruction(bot, [j.exit])) return false
  const dirt = dirtId(bot), air = airId(bot)
  if (!Number.isSafeInteger(air) || !Number.isSafeInteger(dirt)) return false
  for (let n = 1; n <= 3; n++) {
    const b = T.at(bot, column(j, n))
    const expected = n <= j.open && !(j.capped && n === 1) ? air : dirt
    if (b?.stateId !== expected || (expected === dirt && !fullBlock(b))) return false
  }
  if (![0, -1, -2].every(n => T.at(bot, column(j, n))?.stateId === air)) return false
  return perimeter(j).every((p, i) => stableRing(bot, j, p) === j.ring[i])
}

function local(bot, j) {
  const feet = T.feet(bot), rim = column(j, 0)
  return T.same(feet, j.exit) || (feet && feet.x === rim.x && feet.z === rim.z &&
    feet.y >= rim.y - 3 && feet.y <= rim.y + 1)
}

function occupied(bot, j) {
  const rim = column(j, 0)
  // Include the adjacent exterior of another worker approaching this rim.
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -3; dy <= 1; dy++) {
    if (T.routeOccupied(bot, T.shift(rim, dx, dy, dz))) return true
  }
  return false
}

function plan(bot, ctx, unclaimed, sky) {
  const here = T.feet(bot), stock = countDirt(bot)
  if (!here || !bot.entity.onGround || bot.entity.isInWater || stock < 4) return null
  const exit = T.stance(bot, here)
  if (!exit || !sky(bot, exit) || !unclaimed(bot, ctx, exit)) return null
  for (const [dx, dz] of directions) {
    const j = { v: 1, id: randomUUID(), world: T.identity(bot), owner: bot.username, project: ctx.castle.fleetId,
      generation: ctx.castle.fleetProject, exit, dx, dz, stock, original: [],
      ring: [], open: 0, capped: false, restore: false, pending: null }
    if (!unclaimed(bot, ctx, column(j, 1)) || !sky(bot, column(j, 0))) continue
    for (let n = 1; n <= 3; n++) {
      const b = T.at(bot, column(j, n))
      if (b?.name !== 'dirt' || !fullBlock(b) || isOwnPlaced(ctx, b) || !T.clearEstate(bot, ctx, b)) break
      j.original.push(b.stateId)
    }
    if (j.original.length !== 3) continue
    for (const p of perimeter(j)) {
      // No falling, flowing, attached, or grass-spreading cell in this
      // uniform soil enclosure. Surface air and natural stable rock are fine.
      const state = stableRing(bot, j, p)
      if (!Number.isSafeInteger(state)) break
      j.ring.push(state)
    }
    if (valid(bot, j) && intact(bot, j) && !occupied(bot, j) && admittedFaces(bot, j)) return j
  }
  return null
}

// Exact cold or interrupted prefixes stay outside until the original three
// cuts are confirmed. Restore those bottom-up from the same exterior.
function next(bot, j) {
  const here = T.feet(bot)
  if (bot.entity.onGround !== true || !local(bot, j)) return null
  const outside = T.same(here, j.exit), rim = column(j, 0), base = column(j, 3)
  if (!j.restore) {
    if (j.open < 3) return outside && { op: 'dig', depth: j.open + 1 }
    if (outside) return !j.capped && { op: 'walk', target: base }
    return T.same(here, base) && { op: j.capped ? 'sheltered' : 'cap', depth: 1 }
  }
  if (j.capped) return T.same(here, base) && { op: 'uncap', depth: 1 }
  if (outside) return j.open ? { op: 'fill', depth: j.open } : { op: 'done' }
  if (!j.open) return T.same(here, rim) && { op: 'walk', target: j.exit }
  return T.same(here, column(j, j.open)) && { op: 'jump', depth: j.open }
}

function hitFor(j, action) {
  if (action.op === 'dig' || action.op === 'fill') return outsideHit(j, action.depth, action.op === 'fill')
  const cap = column(j, 1)
  if (action.op === 'uncap') return { ref: cap, face: new Vec3(0, -1, 0), cursor: new Vec3(0.5, 0, 0.5) }
  // From below, click the center of the solid horizontal side of the cap.
  return { ref: T.shift(cap, j.dx, 0, j.dz), face: new Vec3(-j.dx, 0, -j.dz),
    cursor: new Vec3(0.5 - j.dx / 2, 0.5, 0.5 - j.dz / 2) }
}

function updated(j, op) {
  if (op === 'cap' || op === 'uncap') return { ...j, capped: op === 'cap', pending: null }
  return { ...j, open: j.open + (op === 'dig' ? 1 : -1), pending: null }
}

function writeCell(bot, ctx, s, j, action, now, hooks) {
  const { op, depth } = action, p = column(j, depth), here = T.feet(bot)
  const dirt = dirtId(bot), required = j.restore ? j.open : 4
  const funded = () => countDirt(bot) >= required
  const epoch = s.epoch
  const armed = { ...j, pending: op === 'jump' ? 'fill' : op }
  const pending = () => s.job === j && hooks.save(bot, s, armed)
  const confirm = () => {
    if (s.job === armed && hooks.ownsReply(bot, ctx, s, j) &&
        T.at(bot, p)?.stateId === (op === 'dig' || op === 'uncap' ? airId(bot) : dirt)) {
      // Keep the original server confirmation after stop, but only on the
      // still-identical pending record. It permits rollback, never another cut.
      const next = updated(j, op)
      if (s.epoch !== epoch || !hooks.activeIntent(bot, ctx, s)) next.restore = true
      hooks.save(bot, s, next)
    }
  }
  if (op === 'jump') {
    // At every confirmed depth this placement restores original dirt. No
    // temporary inventory gain or later removal of a lift is needed.
    const footing = T.at(bot, T.shift(p, 0, -1))?.stateId
    return hooks.jump(bot, ctx, s, here, now, { target: p, footing,
      material: { name: 'dirt', state: dirt }, funded, pending, confirmed: confirm, check: hooks.current })
  }
  const hit = hitFor(j, action), dig = op === 'dig' || op === 'uncap'
  const safe = () => s.job === j && bot.entity.onGround === true && T.same(T.feet(bot), here) && funded() &&
    visible(bot, hit) && !T.occupied(bot, p) && T.clearEstate(bot, ctx, T.at(bot, p))
  if (!safe()) return hooks.hold(bot, ctx, s, now, 'shelter footing, stock or interaction face unavailable')
  return hooks.mutate(bot, ctx, s, now, async live => {
    const ready = () => live() && safe()
    if (dig) {
      // The deep face needs a far-quadrant hit. The ordinary dig defaults
      // to face center, so keep the verified rotation through the RPC.
      await bot.lookAt(hit.ref.plus(hit.cursor), true)
      if (!ready()) return
      s.digging = true
      await bot.dig(T.at(bot, p), 'ignore', hit.face, ready, {
        expectedStateId: dirt, dimension: bot.game.dimension, consume: () => ready() && pending(),
      })
    } else {
      const item = bot.inventory.items().find(i => i.name === 'dirt' && i.count > 0)
      if (!item) return
      await bot.equip(item, 'hand')
      if (!ready()) return
      await bot._placeBlockWithOptions(T.at(bot, hit.ref), hit.face, {
        swingArm: 'right', ...(op === 'fill' && { half: 'top' }),
        canPlace: () => ready() && bot.heldItem?.name === 'dirt' && pending(),
      })
    }
    confirm()
  }, p, hooks.current)
}

function footprint(j) {
  const rim = column(j, 0)
  return { world: j.world, base: column(j, 3), cap: column(j, 1), exit: j.exit, landing: j.exit,
    pocket: [rim], ring: perimeter(j) }
}

// A fresh reader may still have the pending row cached when its original
// dispatching process records the actual server response. Accept exactly the
// next legal receipt of the same episode, without inferring it from the world.
function acknowledged(j, observed) {
  if (!j.pending || observed?.id !== j.id || observed.pending !== null) return false
  const receipt = updated(j, j.pending)
  if (observed.restore === true) receipt.restore = true
  return JSON.stringify(receipt) === JSON.stringify(observed)
}

module.exports = { FILE, valid, column, plan, intact, occupied, local, next, writeCell, footprint, countDirt, acknowledged }
