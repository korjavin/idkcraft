'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { claimBody } = require('../body')
const { scanBatch } = require('../demolition')
const { evacuate, isContainer } = require('../demolition-evacuation')
const { unload } = require('../demolition-storage')
const { freeSlots } = require('../loot')
const { clearGoal, issueGoal } = require('./util')

const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)
const storageFailures = new Set(['need-chest-or-wood', 'no-storage-site', 'deposit-failed',
  'storage-unavailable', 'custom-storage-item'])
const key = item => item.type + ':' + item.metadata
function counts(bot) {
  const result = new Map()
  for (const i of bot.inventory.items()) result.set(key(i), (result.get(key(i)) || 0) + i.count)
  return result
}

function start(bot, area) {
  return { area, initial: counts(bot), removed: 0, deposited: 0, chests: [], evacuation: {},
    queue: [], next: 0, scaffolds: new Map(), steps: new Set(), skip: new Set(), skipDrops: new Set() }
}

function release(bot, ctx, job) {
  if (job.goal && bot.pathfinder.goal === job.goal) clearGoal(bot, ctx)
  for (const [mov, items] of job.scaffolds) mov.scafoldingBlocks = items
  job.scaffolds.clear()
  job.goal = null
}

function pause(bot, ctx) {
  const job = ctx.demolish
  if (!job) return
  release(bot, ctx, job)
  job.deadline = null
}

function cancel(bot, ctx) {
  const job = ctx.demolish
  if (!job) return
  job.team?.stop(job, bot)
  ctx.demolish = null
  release(bot, ctx, job)
  if (job.digging) bot.stopDigging?.()
}

const walking = Symbol('walking')
async function tick(bot, ctx) {
  const job = ctx.demolish
  if (!job) return
  const area = job.area
  const site = job.team?.site || area
  const active = () => ctx.demolish === job && bot.game.dimension === area.dimension && (!job.team || job.team.current(job))
  const finish = reason => {
    if (ctx.demolish !== job) return
    release(bot, ctx, job)
    if (reason === 'done' && job.skip.size) reason = 'partial'
    if (job.steps.size && !reason.includes('step-remains')) reason = (reason === 'done' ? 'incomplete' : reason) + '-step-remains'
    return { reason, removed: job.removed, deposited: job.deposited, chests: job.chests, left: job.skip.size, blocker: job.blocker }
  }
  if (!active()) return finish('dimension-changed')
  const near = p => bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) <= 4
  // Yield instead of awaiting goto so combat and stop can interrupt travel.
  function move(p, exact = false) {
    if (!active()) return false
    job.deadline ??= Date.now() + 30000
    if (Date.now() >= job.deadline) return false
    for (const mov of [ctx.movements, bot.pathfinder.movements]) {
      if (!Array.isArray(mov?.scafoldingBlocks) || job.scaffolds.has(mov)) continue
      job.scaffolds.set(mov, mov.scafoldingBlocks)
      mov.scafoldingBlocks = []
    }
    claimBody(bot, ctx, 'work', { noEditWalk: true })
    const id = 'demolish:' + exact + p
    if (ctx.lastGoalKey !== id || !job.goal || bot.pathfinder.goal !== job.goal) {
      job.goal = exact ? new goals.GoalBlock(p.x, p.y, p.z) : new goals.GoalNear(p.x, p.y, p.z, 3)
      issueGoal(bot, ctx, job.goal, id, false)
    }
    throw walking
  }
  const controls = { active, move }
  // One unreachable or liquid/unbreakable spot must not end the whole job:
  // leave it (and, for a blocker, everything under it) and dig the rest.
  function pick(column) {
    const top = column.blocks.find(b => !job.skip.has(String(b.position)))
    if (!top?.blocker) return top
    for (const b of column.blocks) if (b.position.y <= top.position.y) job.skip.add(String(b.position))
    job.blocker = top.position
  }
  function skip(p) {
    job.skip.add(String(p))
    job.queue = job.queue.filter(b => !b.position.equals(p))
    job.stair = null
    job.deadline = null
    release(bot, ctx, job)
  }
  // A container that cannot be emptied is one block, not the job; no storage
  // means digging on into the pack until it is full.
  function record(result, p) {
    const total = counts(bot)
    // A spare chest or crafting supplies spent expanding storage must not
    // mask a later pickup of the same item from the ruins.
    for (const [id, count] of job.initial) {
      if ((total.get(id) || 0) < count) job.initial.set(id, total.get(id) || 0)
    }
    if (result.deposited) {
      job.deposited += result.deposited
      if (!job.chests.includes(String(result.position))) job.chests.push(String(result.position))
      job.deadline = null
    }
    const reason = result.reason
    if (!reason || ['progress', 'used-for-storage', 'inventory-full'].includes(reason)) return
    if (storageFailures.has(reason)) {
      job.noStorage = reason
      delete job.evacuation.cargo
      job.deadline = null
      release(bot, ctx, job)
      return
    }
    if (p && !['cancelled', 'storage-buffer'].includes(reason)) return skip(p)
    return finish(reason)
  }
  let at = null

  try {
    const items = bot.inventory.items()
    const total = counts(bot)
    const recovered = items.find(i => total.get(key(i)) > (job.initial.get(key(i)) || 0))
    const full = freeSlots(bot) < 2 || bot.inventory.emptySlotCount() < 2
    if (job.evacuation.cargo) {
      if (job.team && !job.team.acquire(job)) return
      return record(await evacuate(bot, ctx, site, job.evacuation.at, job.evacuation, controls))
    }
    if (full && job.noStorage) return finish(job.noStorage)
    if (full || (job.sweep && recovered && !job.noStorage)) {
      const item = recovered || items.find(i => i.stackSize > 1 && !['chest', 'crafting_table'].includes(i.name))
      if (!item) return finish('inventory-full')
      const count = recovered ? Math.min(item.count, total.get(key(item)) - (job.initial.get(key(item)) || 0)) : item.count
      if (job.team && !job.team.acquire(job)) return
      const result = await unload(bot, ctx, site, { ...item, count }, controls)
      return record(result)
    }
    const drop = Object.entries(bot.entities || {}).find(([id, e]) => {
      if (e?.name !== 'item' || e.isValid === false || !e.position) return false
      const p = e.position.floored()
      // Items below the floor are outside the job (farms, mobs, other bots).
      return !job.skipDrops.has(id) && p.x >= area.minX && p.x <= area.maxX && p.z >= area.minZ && p.z <= area.maxZ &&
        p.y >= area.minY && p.y <= area.maxY
    })
    if (drop) {
      const p = drop[1].position.floored()
      if (bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block') {
        if (!move(p, true)) {
          job.skipDrops.add(drop[0])
          job.deadline = null
          release(bot, ctx, job)
          return
        }
      } else if (job.sweep) job.skipDrops.add(drop[0])
    }
    if (job.goal && !job.stair && ctx.lastGoalKey?.startsWith('demolish:true')) {
      release(bot, ctx, job)
      job.deadline = null
    }
    if (job.sweep) return finish(job.noStorage && recovered ? job.noStorage : 'done')
    if (!job.queue.length) {
      job.queue = job.pending || []
      job.pending = null
      const batch = scanBatch(bot, area, job.next)
      for (const column of batch.columns) {
        if (!column.blocks) return finish(column.reason)
        const top = pick(column)
        if (top) job.queue.push(top)
      }
      job.next = batch.next
      if (job.next !== null) {
        // Accumulate just the highest block in each column before choosing a dig.
        job.pending = job.queue
        job.queue = []
        return
      }
      job.next = 0
      if (!job.queue.length) {
        if (Date.now() < (job.settle || 0)) return
        job.sweep = true
        return
      }
      job.queue.sort((a, b) => b.position.y - a.position.y)
    }
    const target = job.queue[0]
    const p = target.position
    at = p
    // A single temporary stair can put the top of a low tower in reach.
    // Only build on solid ground inside the demolition volume. The next
    // complete scan removes the stair before completion.
    if (!near(p) && p.y === area.minY + 4 && !job.steps.size) {
      const dirt = items.find(i => i.name === 'dirt')
      const up = new Vec3(0, 1, 0)
      const safe = q => q.x >= area.minX && q.x <= area.maxX && q.z >= area.minZ && q.z <= area.maxZ &&
        near(q) && !bot.entity.position.floored().equals(q) &&
        ['stone', 'grass_block', 'dirt', 'cobblestone'].includes(bot.blockAt(q.minus(up))?.name) &&
        [0, 1, 2].every(y => air(bot.blockAt(q.offset(0, y, 0))))
      const q = dirt && [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => p.offset(x, -4, z)).find(safe)
      if (q) {
        release(bot, ctx, job)
        await bot.equip(dirt, 'hand')
        if (!active()) return
        if (!safe(q) || bot.heldItem?.name !== 'dirt') return skip(p)
        await bot.placeBlock(bot.blockAt(q.minus(up)), up)
        if (!active()) return
        if (bot.blockAt(q)?.name !== 'dirt') return skip(p)
        job.steps.add(String(q))
        job.stair = q.plus(up)
      }
    }
    if (!near(p) && job.stair) {
      if (!move(job.stair, true)) {
        const step = job.stair.offset(0, -1, 0)
        const dirt = bot.blockAt(step)
        if (near(step) && dirt?.name === 'dirt' && air(bot.blockAt(job.stair)) && active()) {
          await bot.dig(dirt, undefined, undefined, active)
          if (air(bot.blockAt(step))) job.steps.delete(String(step))
        }
        if (job.steps.size) return finish('unreachable-step-remains')
        return skip(p)
      }
    }
    if (!near(p)) {
      if (!move(p)) return skip(p)
    }
    release(bot, ctx, job)
    const block = bot.blockAt(p)
    const valid = () => {
      const current = bot.blockAt(p)
      return active() && near(p) && current?.name === target.name && current.stateId === target.stateId
    }
    if (!valid()) { job.queue.shift(); return }
    const tool = bot.pathfinder.bestHarvestTool?.(block)
    if (tool) await bot.equip(tool, 'hand')
    // Per-block problems skip that block; a changed block is rescanned.
    if (!valid()) { job.queue.shift(); return }
    const harvest = () => !block.harvestTools || !!block.harvestTools[bot.heldItem?.type]
    if (!harvest()) return skip(p)
    if (isContainer(block.name)) {
      if (job.noStorage) return skip(p)
      if (job.team && !job.team.acquire(job)) return
    }
    // Pending cargo outlives a skipped source block.
    job.evacuation.at = p
    const result = await evacuate(bot, ctx, site, p, job.evacuation, controls)
    if (!result.ready) return record(result, p)
    if (!valid() || !harvest()) { job.queue.shift(); return }
    if (bot.entity.position.floored().equals(p.offset(0, 1, 0)) &&
        bot.blockAt(p.offset(0, -1, 0))?.boundingBox !== 'block') return finish('unsafe-footing')
    job.digging = true
    try { await bot.dig(block, undefined, undefined, valid) } finally { job.digging = false }
    if (!active()) return
    if (!air(bot.blockAt(p))) return skip(p)
    at = null
    if (!job.steps.delete(String(p))) job.removed++
    job.stair = null
    job.deadline = null
    job.settle = Date.now() + 1500
    job.queue.shift()
    const width = area.radius * 2 + 1
    const index = (p.x - area.minX) * width + p.z - area.minZ
    const next = scanBatch(bot, area, index, 1).columns[0]
    if (!next.blocks) return finish(next.reason)
    const top = pick(next)
    if (top) {
      job.queue.push(top)
      job.queue.sort((a, b) => b.position.y - a.position.y)
    }
  } catch (error) {
    if (error === walking) return
    if (at && active()) return skip(at)
    return finish('interaction-failed')
  }
}

function report(bot, { reason = 'active', removed, deposited, chests, blocker, left, skip }) {
  left ??= skip?.size
  let line = `demolition ${reason}: ${removed} removed, ${deposited} deposited`
  if (left) line += `, ${left} left (skipped)`
  if (blocker) line += ` blocked at ${blocker}`
  for (const chest of chests) {
    if (line.length + chest.length > 230) {
      bot.chat(line)
      line = 'demolition storage'
    }
    line += ' ' + chest
  }
  bot.chat(line)
}

module.exports = { start, tick, cancel, pause, report }
