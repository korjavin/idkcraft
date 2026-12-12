'use strict'

const { Vec3 } = require('vec3')
const { RaycastIterator } = require(require.resolve('prismarine-world', { paths: [require.resolve('mineflayer')] })).iterators
const { protects } = require('../farm-plan')
const castle = require('../castle')
const { countItems } = require('../perception')
const { stepGen } = require('../step')
const { yawPitchFor, yawDiff } = require('../bridge/look')

// At most one climb (two pours) per body. This outlives ctx.recovery, but
// never a reconnect, dimension change or observed replacement of a source.
const records = new WeakMap()
const air = new Set(['air', 'cave_air', 'void_air'])
const count = (bot, name) => countItems(bot, n => n === name)
const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z

function level(block) {
  if (block?.name !== 'water') return null
  const n = block.getProperties?.()?.level ?? block.metadata
  return /^(?:[0-9]|1[0-5])$/.test(String(n)) ? Number(n) : null
}

function protectedCell(ctx, p) {
  return protects(ctx.farmBuild, p, 'water') ||
    castle.anyCastle(ctx, c => castle.yardRing(c, p) || castle.apronOf(c, p))
}

// bridge/chunks.js replaces the column on snapshot refresh and bumps
// gens on unload, even if a replacement arrives before our next tick.
function generation(bot, p) {
  const key = Math.floor(p.x / 16) + ',' + Math.floor(p.z / 16)
  return bot._chunks?.gens?.get(key) || 0
}

function observe(bot, now = Date.now()) {
  const list = records.get(bot)
  if (!list) return []
  for (const r of [...list]) {
    const b = bot.blockAt(r.cell)
    // A confirmed source stays reserved across long interruptions while
    // continuity is observable. Never reacquire an unloaded or protected cell.
    const column = r.column.deref()
    if (r.dimension !== bot.game?.dimension || r.world.deref() !== bot.world ||
        !column || column !== bot.world?.getColumnAt?.(r.cell) || generation(bot, r.cell) !== r.gen ||
        !b || protectedCell(r.ctx, r.cell)) {
      list.splice(list.indexOf(r), 1)
    } else if (r.owned) {
      if (level(b) !== 0) list.splice(list.indexOf(r), 1)
    } else if (now - r.at > 6000 || (!air.has(b.name) && level(b) !== 0)) {
      list.splice(list.indexOf(r), 1)
    } else if (level(b) === 0 && count(bot, 'bucket') === r.empty + 1 &&
        count(bot, 'water_bucket') === r.full - 1) {
      r.owned = true
    }
  }
  return list
}

function canPour(bot, ctx, cell) {
  return !ctx.paused && !ctx.unstickNoEdit && bot.heldItem?.name === 'water_bucket' &&
    air.has(bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name) && !protectedCell(ctx, cell)
}

function beginPour(bot, ctx, cell, owner) {
  const list = observe(bot)
  const p = new Vec3(cell.x, cell.y, cell.z)
  const column = bot.world?.getColumnAt?.(p)
  if (!column || !bot.game?.dimension || !canPour(bot, ctx, cell) ||
      list.length >= 2 || list.some(r => r.owner !== owner || !r.owned || same(r.cell, p))) return false
  if (!records.has(bot)) {
    records.set(bot, list)
    // bridge/chunks.js emits (oldBlock, newBlock). A replacement between
    // ticks invalidates ownership even if the cell already reads water again.
    bot.on?.('blockUpdate', (old, next) => {
      if (!next?.position) return
      const i = list.findIndex(r => same(r.cell, next.position))
      if (i >= 0 && level(old) === 0 && level(next) !== 0) list.splice(i, 1)
    })
  }
  list.push({ ctx, owner, cell: p, dimension: bot.game?.dimension, at: Date.now(),
    world: new WeakRef(bot.world), column: new WeakRef(column), gen: generation(bot, p),
    full: count(bot, 'water_bucket'), empty: count(bot, 'bucket'), tries: 0, retry: 0 })
  return true
}

function reserved(bot, cell) {
  return observe(bot).some(r => same(r.cell, cell))
}

function owns(bot, cell) {
  return observe(bot).some(r => r.owned && same(r.cell, cell)) && level(bot.blockAt(new Vec3(cell.x, cell.y, cell.z))) === 0
}

// An empty bucket can intercept another source before the target.
function visible(bot, cell) {
  const p = bot.entity?.position
  if (!p) return false
  const eye = new Vec3(p.x, p.y + (bot.entity.eyeHeight ?? 1.62), p.z)
  const ray = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5).minus(eye)
  const d = ray.norm()
  if (d > 4.4) return false
  const trace = new RaycastIterator(eye, ray.scaled(1 / (d || 1)), d)
  for (let q = eye.floored(); q; q = trace.next()) {
    if (same(q, cell)) return true
    const b = bot.blockAt(new Vec3(q.x, q.y, q.z))
    if (!air.has(b?.name) && !(level(b) > 0)) return false
  }
  return false
}

function aimedAt(bot, point) {
  const p = bot.entity?.position
  if (!p || bot.pathfinder?.isMoving?.()) return false
  const eye = new Vec3(p.x, p.y + (bot.entity.eyeHeight ?? 1.62), p.z)
  const { yaw, pitch } = yawPitchFor(eye, point)
  return Math.abs(yawDiff(yaw, bot.entity.yaw)) < 0.001 && Math.abs(pitch - bot.entity.pitch) < 0.001
}

function canScoop(bot, cell) {
  return !bot.pathfinder?.isMoving?.() && bot.heldItem?.name === 'bucket' && owns(bot, cell) && visible(bot, cell)
}

async function scoop(bot, cell, live) {
  if (!live() || !canScoop(bot, cell)) return
  const aim = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5)
  await bot.lookAt(aim, true)
  const canActivate = () => live() && canScoop(bot, cell) && aimedAt(bot, aim)
  const expectedSource = { x: cell.x, y: cell.y, z: cell.z }
  if (canActivate()) bot.activateItem(false, { expectedItem: 'bucket', expectedSource, canActivate })
}

// Only consume a tick for actual work. Inaccessible sources and retry
// backoff leave the next action free to move the body or replenish kit.
function cleanup(bot, ctx, now = Date.now()) {
  const safe = () => !ctx.paused && !ctx.recovery && !ctx.breath && !ctx.retreat && !ctx.unstickNoEdit &&
    !ctx.inShelter && !ctx.fleeTargetId && !ctx.lead && !ctx.comehome && !ctx.gocastle &&
    !ctx.eatInFlight && !ctx.digInFlight && !ctx.placeInFlight && !ctx.castleBuildFlight &&
    !ctx.equipInFlight && !ctx.craftInFlight && !ctx.gearInFlight && !ctx.reclaimInFlight &&
    !ctx.farmBuilderFlight && !bot.currentWindow && bot.entity?.onGround && !bot.pathfinder?.isMoving?.()
  const list = observe(bot, now)
  if (!list.length || !safe()) return false
  const r = list.slice().sort((a, b) => b.cell.y - a.cell.y).find(r =>
    r.owned && !r.owner.alive?.() && r.tries < 3 && now >= r.retry && visible(bot, r.cell) && owns(bot, r.cell))
  const item = r && bot.inventory.items().find(i => i.name === 'bucket')
  if (!item) return false
  const gen = stepGen(ctx)
  const body = ctx.body
  r.tries++
  r.retry = now + 3000
  const deadline = r.retry
  const live = () => safe() && ctx.body === body && stepGen(ctx) === gen && list.includes(r) &&
    deadline === r.retry && Date.now() < deadline
  void (async () => {
    if (!live()) return
    if (bot.heldItem?.name !== 'bucket') {
      ctx.equipInFlight = true
      try { await bot.equip(item, 'hand') } finally { ctx.equipInFlight = false }
    }
    await scoop(bot, r.cell, live)
  })().catch(() => {}) // next observation verifies the source or retries
  return true
}

module.exports = { beginPour, canPour, reserved, owns, canScoop, scoop, observe, cleanup, level, visible, aimedAt }
