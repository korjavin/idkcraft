'use strict'

const { firstSapling } = require('./harvest')
const { findFloating } = require('./tree-plan')
const fleet = require('../fleet-castle')
const Vec3 = require('vec3')
const { worldDimensionKey } = require('../memory-location')

const TTL = 15 * 60000
const MAX_TREES = 32

const base = tree => tree.stump || tree.logs.at(-1)
const same = (a, b) => base(a)?.equals(base(b)) || a.logs.some(p => b.logs.some(q => q.equals(p)))

// Remember the intact tree before a single-block task changes its shape.
// Keep one entry even when bring chops several logs from the same trunk.
function enqueue(ctx, tree, bot) {
  if (!tree) return
  const queue = ctx.treeQueue ??= []
  if (bot) tree.world ??= worldDimensionKey(bot)
  const old = queue.find(t => t.world === tree.world && same(t, tree))
  if (old) return old
  if (queue.length >= MAX_TREES) queue.shift()
  tree.at ??= Date.now()
  queue.push(tree)
  return tree
}

function ready(bot, ctx, now, grounds) {
  if (ctx.deforest || ctx.bring || ctx.patch || ctx.demolish || (ctx.flat && !ctx.flat.parked) ||
      ctx.digInFlight || ctx.placeInFlight || ctx.deforestFlight ||
      !bot.canDigBlock || !bot.registry?.blocksByName || !(bot.inventory?.emptySlotCount?.() > 0) ||
      !bot.entity?.position?.distanceTo || bot.currentWindow) return false
  const world = worldDimensionKey(bot)
  const queue = (ctx.treeQueue || []).filter(t => !t.world || t.world === world)
  const near = queue.find(t => !(t.retryAt > now) && bot.entity.position.distanceTo(base(t)) <= 48 &&
    (t.logs.length || firstSapling(bot) || now >= t.supplyAt))
  if (near && !grounds) return near
  if (!grounds && now < ctx.treeScanAt) return false
  ctx.treeScanAt = now + 30000
  // Yield a newly spotted tree to the nearest visible teammate. A queued
  // tree still belongs to the worker that began its harvest.
  const tree = findFloating(bot, grounds?.radius ?? 20, plan => {
    if (queue.some(t => same(t, plan))) return true
    if (grounds) return !grounds.owns(base(plan))
    const here = bot.entity.position.distanceTo(base(plan))
    return fleet.roster().some(name => {
      const d = bot.players?.[name]?.entity?.position?.distanceTo?.(base(plan))
      return name !== bot.username && (d < here || (d === here && name < bot.username))
    })
  }, grounds?.center)
  return enqueue(ctx, tree, bot)
}

function remove(ctx, tree) {
  ctx.treeQueue = ctx.treeQueue.filter(t => t !== tree)
}

function point(p) {
  if (!p || ![p.x, p.y, p.z].every(Number.isSafeInteger) ||
      Math.abs(p.x) >= 30000000 || Math.abs(p.z) >= 30000000 || p.y < -64 || p.y > 319) return null
  return new Vec3(p.x, p.y, p.z)
}

// Only exact cells from one previously recognized tree can survive a
// restart. Never serialize a walk, a scaffold receipt or a clearing radius.
// Preserve the original timestamp through periodic saves and redeploys.
function records(bot, queue, now, saving = false) {
  const world = worldDimensionKey(bot)
  if (!world || !Array.isArray(queue)) return
  const out = []
  for (const t of queue.slice(-MAX_TREES)) {
    if (t?.world !== world || typeof t.name !== 'string' || !Number.isSafeInteger(t.at) || t.at > now || now - t.at > TTL ||
        !/^(oak|birch|spruce|jungle|dark_oak|acacia|mangrove|cherry|pale_oak)_log$/.test(t.name) ||
        !Array.isArray(t.logs) || t.logs.length > 256) continue
    const stump = point(t.stump)
    const cells = t.logs.map(point)
    const center = stump || cells.at(-1)
    if (!center || (t.stump !== null && !stump) || cells.some(p => !p ||
        Math.abs(p.x - center.x) > 12 || Math.abs(p.z - center.z) > 12 || Math.abs(p.y - center.y) > 40)) continue
    const logs = saving ? cells.filter(p => {
      // A late disconnect may have unloaded the chunk. Recheck it on site.
      try { const b = bot.blockAt(p); return !b || b.name === t.name } catch (_) { return true }
    }) : cells
    if (stump || logs.length) out.push({ world, at: t.at, name: t.name, stump, logs, floating: t.floating === true })
  }
  return out
}

function restore(bot, ctx, queue, now) {
  const entries = records(bot, queue, now)
  if (!entries?.length) return
  for (const tree of entries) enqueue(ctx, { ...tree, supplyAt: 0 }, bot)
  console.log(`tree restore pending=${entries.length} logs=${entries.reduce((sum, t) => sum + t.logs.length, 0)}`)
}

module.exports = { enqueue, ready, base, remove, records, restore }
