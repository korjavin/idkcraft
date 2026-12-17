'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { clearGoal, issueGoal } = require('./util')
const { claimBody } = require('../body')

const up = new Vec3(0, 1, 0)
const dry = b => b?.boundingBox === 'block' && String(b.getProperties?.()?.waterlogged) !== 'true'
const air = b => b?.name === 'air' || b?.name === 'cave_air'

// Flood even unsafe cells so a deep or wet end disqualifies the whole hole.
// Include diagonal connections to avoid sealing off a winding trench.
function survey(bot, job, approved) {
  const cells = new Map()
  for (let x = job.minX; x <= job.maxX; x++) {
    for (let z = job.minZ; z <= job.maxZ; z++) {
      const p = new Vec3(x, job.minY - 1, z)
      const block = bot.blockAt(p)
      if (!dry(block)) cells.set(x + ',' + z, p)
    }
  }
  const targets = []
  for (const [key, start] of cells) {
    cells.delete(key)
    const group = [start], fill = []
    let safe = true
    for (const p of group) {
      if (p.x === job.minX || p.x === job.maxX || p.z === job.minZ || p.z === job.maxZ) safe = false
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const k = (p.x + dx) + ',' + (p.z + dz)
          if (cells.has(k)) { group.push(cells.get(k)); cells.delete(k) }
        }
      }
      if (!safe || group.length > 9) continue
      if (!air(bot.blockAt(p)) || !air(bot.blockAt(p.plus(up)))) safe = false
      const below = p.minus(up)
      if (!dry(bot.blockAt(below))) {
        if (!air(bot.blockAt(below)) || !dry(bot.blockAt(below.minus(up)))) safe = false
        fill.push(below)
      }
      fill.push(p)
    }
    if (!safe || group.length > 9) continue
    const span = axis => Math.max(...group.map(p => p[axis])) - Math.min(...group.map(p => p[axis])) + 1
    const w = span('x'), h = span('z')
    // A partially filled crater can become a line. Only allow that shape
    // on recheck when every remaining block was part of the original job.
    if (approved && fill.some(p => !approved.has(String(p)))) continue
    if (w > 3 || h > 3 || (!approved && group.length >= 3 && group.length <= Math.max(w, h))) continue
    targets.push(...fill)
  }
  return targets
}

// Mineflayer can bridge gaps even with canDig=false. Remove all scaffold
// choices before the first path calculation and keep the original lists.
function restore(job) {
  for (const [mov, items] of job.scaffolds || []) mov.scafoldingBlocks = items
  job.scaffolds = null
  job.goal = null
}

function cancel(bot, ctx) {
  if (!ctx.patch) return
  if (ctx.patch.goal && bot.pathfinder?.goal === ctx.patch.goal) clearGoal(bot, ctx)
  restore(ctx.patch)
  ctx.patch = null
}

async function tick(bot, ctx) {
  const job = ctx.patch
  const finish = reason => {
    if (ctx.patch !== job) return
    clearGoal(bot, ctx)
    cancel(bot, ctx)
    ctx.paused = true
    ctx.work = false
    bot.chat(`patch ${reason}: ${job.placed} dirt placed, ${job.targets.length - job.placed} blocks remaining`)
  }
  if (bot.game.dimension !== job.area.dimension) return finish('dimension changed')
  const p = job.targets[job.placed]
  if (!p) return finish('done')
  const dirt = bot.inventory.items().find(item => item.name === 'dirt')
  if (!dirt) return finish('out of dirt')
  if (bot.entity.position.distanceTo(p.offset(0.5, 1, 0.5)) > 3) {
    job.deadline ??= Date.now() + 30000
    if (Date.now() > job.deadline) return finish('out of reach')
    if (process.env.BOT_BODY !== 'baritone') {
      job.scaffolds ??= new Map()
      for (const mov of [ctx.movements, bot.pathfinder?.movements]) {
        if (!Array.isArray(mov?.scafoldingBlocks) || job.scaffolds.has(mov)) continue
        job.scaffolds.set(mov, mov.scafoldingBlocks)
        mov.scafoldingBlocks = []
      }
    }
    claimBody(bot, ctx, 'work', { noEditWalk: true })
    const key = 'patch:' + p
    if (ctx.lastGoalKey !== key || !bot.pathfinder.goal) {
      job.goal = new goals.GoalNear(p.x, job.area.minY, p.z, 2)
      issueGoal(bot, ctx, job.goal, key, false)
    }
    return
  }
  clearGoal(bot, ctx)
  restore(job)
  job.deadline = null
  try {
    await bot.equip(dirt, 'hand')
    if (ctx.patch !== job) return
    const ref = bot.blockAt(p.minus(up))
    // A valid component spans at most three cells. Recheck it and its rim
    // after travel and equip in case a player opened a trench or water flowed in.
    const local = { minY: job.area.minY, minX: p.x - 3, maxX: p.x + 3, minZ: p.z - 3, maxZ: p.z + 3 }
    if (bot.game.dimension !== job.area.dimension || !dry(ref) || bot.heldItem?.name !== 'dirt' ||
        !survey(bot, local, job.approved).some(cell => cell.equals(p))) return finish('site or hand changed')
    await bot.placeBlock(ref, up)
    if (ctx.patch !== job) return
    if (bot.blockAt(p)?.name !== 'dirt') return finish('placement unverified')
    job.placed++
    if (job.placed === job.targets.length) finish('done')
  } catch (_) { finish('placement failed') }
}

module.exports = { survey, tick, cancel }
