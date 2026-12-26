'use strict'

const { firstSapling } = require('./harvest')
const { findFloating } = require('./tree-plan')
const fleet = require('../fleet-castle')

const base = tree => tree.stump || tree.logs.at(-1)
const same = (a, b) => base(a)?.equals(base(b)) || a.logs.some(p => b.logs.some(q => q.equals(p)))

// Remember the intact tree before a single-block task changes its shape.
// Keep one entry even when bring chops several logs from the same trunk.
function enqueue(ctx, tree) {
  if (!tree) return
  const queue = ctx.treeQueue ??= []
  const old = queue.find(t => same(t, tree))
  if (old) return old
  if (queue.length >= 32) queue.shift()
  queue.push(tree)
  return tree
}

function ready(bot, ctx, now) {
  if (ctx.deforest || ctx.bring || ctx.patch || ctx.demolish || (ctx.flat && !ctx.flat.parked) ||
      ctx.digInFlight || ctx.placeInFlight || ctx.deforestFlight ||
      !bot.canDigBlock || !bot.registry?.blocksByName || !(bot.inventory?.emptySlotCount?.() > 0) ||
      !bot.entity?.position?.distanceTo || bot.currentWindow) return false
  const queue = ctx.treeQueue || []
  const near = queue.find(t => !(t.retryAt > now) && bot.entity.position.distanceTo(base(t)) <= 48 &&
    (t.logs.length || firstSapling(bot) || now >= t.supplyAt))
  if (near) return near
  if (now < ctx.treeScanAt) return false
  ctx.treeScanAt = now + 30000
  // Yield a newly spotted tree to the nearest visible teammate. A queued
  // tree still belongs to the worker that began its harvest.
  const tree = findFloating(bot, 20, plan => {
    if (queue.some(t => same(t, plan))) return true
    const here = bot.entity.position.distanceTo(base(plan))
    return fleet.roster().some(name => {
      const d = bot.players?.[name]?.entity?.position?.distanceTo?.(base(plan))
      return name !== bot.username && (d < here || (d === here && name < bot.username))
    })
  })
  return enqueue(ctx, tree)
}

function remove(ctx, tree) {
  ctx.treeQueue = ctx.treeQueue.filter(t => t !== tree)
}

module.exports = { enqueue, ready, base, remove }
