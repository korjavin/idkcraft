'use strict'

const { stepDone, stepFailed } = require('../step')
const { clearGoal } = require('./util')
const { firstSapling, isSaplingName } = require('./harvest')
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

function start(bot, ctx, plan) {
  if (!plan || ctx.deforest || ctx.deforestFlight || !bot.canDigBlock || !bot.registry?.blocksByName) return false
  const tree = enqueue(ctx, plan)
  if (tree.retryAt > Date.now()) return false
  const job = require('./deforest').prepare(bot, base(tree), 12, false, null, tree)
  if (typeof job === 'string') return false
  clearGoal(bot, ctx)
  ctx.deforest = job
  return true
}

// Called only after the ladder has recovered its temporary supports and swept
// the drops. An unloaded or deferred branch still counts as unfinished.
function finish(bot, ctx, job, now, walk) {
  const tree = job.tree
  const p = tree.stump
  const left = tree.logs.filter(q => {
    const b = bot.blockAt(q)
    return !b || b.name === tree.name
  })
  const end = result => {
    console.log(`tree finish stump=${p} cut=${job.cut} left=${left.length} result=${result}`)
    if (result === 'retry') {
      tree.attempts = (tree.attempts || 0) + 1
      tree.retryAt = now + Math.min(600000, 60000 * tree.attempts)
      tree.supplyAt = now + 120000
    } else ctx.treeQueue = ctx.treeQueue.filter(t => t !== tree)
    if (job.treeStep !== undefined) {
      if (result === 'retry') stepFailed(ctx, 'tree-retry', job.treeStep)
      else stepDone(ctx, job.treeStep)
    }
    if (job.supplyUntil) clearGoal(bot, ctx)
    require('./deforest').cancel(bot, ctx)
  }
  if (left.length) return end('retry')
  if (!p) return end('no-soil')
  tree.logs = []
  const block = bot.blockAt(p)
  if (!block) return end('retry')
  if (isSaplingName(block.name) || block.name.endsWith('_log')) return end('already-planted')
  if (!firstSapling(bot)) {
    const saplings = Object.keys(bot.registry.itemsByName || {}).filter(n => isSaplingName(n) && n !== 'dark_oak_sapling')
    job.supplyUntil ??= now + 30000
    if (saplings.length && now < job.supplyUntil && require('./acquire').fromChest(bot, ctx, saplings, 1,
      { stockedOnly: true, anchor: p, radius: 32 }) === 'running') return
    return end('retry')
  }
  if (bot.entity.position.distanceTo(p.offset(0.5, 0, 0.5)) > 3) {
    if (!walk(bot, ctx, job, p, 2, 'deforest:stump:' + p, now)) end('retry')
    return
  }
  clearGoal(bot, ctx)
  ctx.lastGoalKey = 'deforest:plant:' + p
  ctx.deforestFlight = 'plant'
  void require('./reforest').replantStump(bot, ctx, p, ctx.lastGoalKey).then(ok => {
    if (ctx.deforest === job) end(ok ? 'planted' : 'retry')
  }).finally(() => { ctx.deforestFlight = null })
}

module.exports = { enqueue, ready, start, finish }
