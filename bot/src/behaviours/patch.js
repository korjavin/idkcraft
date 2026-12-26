'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { clearGoal, issueGoal } = require('./util')
const { claimBody } = require('../body')

const MAX_SPAN = 12
const MAX_DEPTH = 32
const up = new Vec3(0, 1, 0)
const dry = b => b?.boundingBox === 'block' && String(b.getProperties?.()?.waterlogged) !== 'true'
const air = b => b?.name === 'air' || b?.name === 'cave_air'

const sides = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const support = b => dry(b) && /^(dirt|grass_block|stone|andesite|diorite|granite|deepslate|cobblestone|gravel|sand|sandstone|clay|coarse_dirt|podzol|rooted_dirt)$/.test(b.name)

// Retain the original opening even when a peer has covered part of it.
// Every air cell below the lip must be bounded by the pit or a solid wall.
function enclosed(bot, pit) {
  const floors = new Map()
  // Bridge types include passive (villagers), animal, hostile and fallback mob.
  const occupants = [bot.entity, ...Object.values(bot.players || {}).map(p => p.entity),
    ...Object.values(bot.entities || {}).filter(e => e?.name !== 'item' && e?.type !== 'projectile')]
  for (const p of pit.values()) {
    const top = bot.blockAt(p)
    if ((!air(top) && top?.name !== 'dirt') || !air(bot.blockAt(p.plus(up)))) return false
    for (const face of sides) {
      const rim = p.minus(face)
      if (!pit.has(String(rim)) && !dry(bot.blockAt(rim))) return false
    }
    for (let depth = 1; depth <= MAX_DEPTH; depth++) {
      const q = p.offset(0, -depth, 0)
      const block = bot.blockAt(q)
      if (dry(block)) {
        floors.set(String(p), depth)
        if (occupants.some(e => {
          const pos = e?.position
          return pos && pos.y < p.y + 1 && pos.y >= q.y &&
            Math.max(Math.abs(pos.x - p.x - 0.5), Math.abs(pos.z - p.z - 0.5)) < 0.5 + (e.width || 0.6) / 2
        })) return false
        break
      }
      if (!air(block) || depth === MAX_DEPTH) return false
    }
  }
  // An air pocket under a higher neighboring floor is a side passage.
  for (const p of pit.values()) for (const face of sides) {
    const neighbor = p.minus(face)
    for (let depth = floors.get(String(neighbor)) || 1; depth < floors.get(String(p)); depth++) {
      if (!dry(bot.blockAt(neighbor.offset(0, -depth, 0)))) return false
    }
  }
  return true
}

// Assign layers from usable faces inward, before rotating each layer by fleet slot.
function coverLayers(bot, group, covers) {
  const pit = new Map(group.map(p => [String(p), p]))
  // Diagonal contact alone does not establish a single enclosed pit.
  const connected = new Set([group[0]])
  for (const p of connected) for (const f of sides) {
    const next = pit.get(String(p.minus(f)))
    if (next) connected.add(next)
  }
  if (connected.size !== group.length || !enclosed(bot, pit)) return false
  group = group.filter(p => air(bot.blockAt(p)))
  const layers = new Map()
  let front = group.filter(p => sides.some(f => support(bot.blockAt(p.minus(f)))))
  for (let layer = 0; front.length; layer++) {
    for (const p of front) layers.set(p, layer)
    front = group.filter(p => !layers.has(p) && sides.some(f => layers.has(pit.get(String(p.minus(f))))))
  }
  if (layers.size !== group.length) return false
  for (const [p, layer] of layers) covers.set(p, { pit, layer })
  return true
}

// Flood unsafe cells too so wet ends disqualify the whole hole.
// Include diagonal connections to avoid sealing off a winding trench.
function survey(bot, job, approved, covers = new Map()) {
  const cells = new Map()
  for (let x = job.minX; x <= job.maxX; x++) {
    for (let z = job.minZ; z <= job.maxZ; z++) {
      const p = new Vec3(x, job.minY - 1, z)
      const block = bot.blockAt(p)
      // Recover interrupted covers for the safety survey, never as targets.
      if (!dry(block) || (!approved && block.name === 'dirt' && air(bot.blockAt(p.minus(up))))) cells.set(x + ',' + z, p)
    }
  }
  const targets = []
  for (const [key, start] of cells) {
    cells.delete(key)
    const group = [start], fill = []
    let safe = true, deep = false
    for (const p of group) {
      if (p.x === job.minX || p.x === job.maxX || p.z === job.minZ || p.z === job.maxZ) safe = false
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const k = (p.x + dx) + ',' + (p.z + dz)
          if (cells.has(k)) { group.push(cells.get(k)); cells.delete(k) }
        }
      }
      if (!safe || group.length > MAX_SPAN ** 2) continue
      const covered = bot.blockAt(p)?.name === 'dirt'
      if ((!covered && !air(bot.blockAt(p))) || !air(bot.blockAt(p.plus(up)))) safe = false
      const below = p.minus(up)
      if (!dry(bot.blockAt(below))) {
        if (!air(bot.blockAt(below))) safe = false
        if (!dry(bot.blockAt(below.minus(up)))) deep = true
        if (!covered) fill.push(below)
      }
      if (!covered) fill.push(p)
    }
    if (!safe || !fill.length || group.length > MAX_SPAN ** 2) continue
    const span = axis => Math.max(...group.map(p => p[axis])) - Math.min(...group.map(p => p[axis])) + 1
    const w = span('x'), h = span('z')
    // A partially filled crater can become a line. Only allow that shape
    // on recheck when every remaining block was part of the original job.
    if (approved && fill.some(p => !approved.has(String(p)))) continue
    const long = Math.max(w, h), short = Math.min(w, h)
    if (long > MAX_SPAN) continue
    // Reject narrow channels and sparse bends even if their bounding box fits.
    if (!approved && group.length >= 3 &&
        (long > 2 * short || group.length <= long || group.length * 2 < w * h)) continue
    if (deep) {
      // A shallow repair must never silently become a cover during recheck.
      if (!approved && coverLayers(bot, group, covers)) targets.push(...group.filter(p => covers.has(p)))
    } else targets.push(...fill)
  }
  if (!approved && targets.length) rotateColumns(bot, targets)
  if (covers.size) targets.sort((a, b) => (covers.get(a)?.layer || 0) - (covers.get(b)?.layer || 0))
  return targets
}

function rotateColumns(bot, targets) {
  const names = (process.env.BOT_FLEET || '').split(',').map(name => name.trim()).filter(Boolean)
  const slot = names.indexOf(bot.username)
  if (slot > 0 && process.env.BOT_STANDALONE !== '1') {
    // Rotate whole columns so the lower block always comes first.
    const starts = []
    targets.forEach((p, i) => {
      if (!i || p.x !== targets[i - 1].x || p.z !== targets[i - 1].z) starts.push(i)
    })
    const offset = starts[Math.floor(slot * starts.length / names.length)]
    targets.push(...targets.splice(0, offset))
  }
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
    if (job.tidy) return job.tidy(job, reason)
    ctx.paused = true
    ctx.work = false
    bot.chat(`patch ${reason}: ${job.placed} dirt placed, ${job.targets.length - job.placed - job.filled} blocks remaining${job.filled ? `, ${job.filled} already filled` : ''}`)
  }
  if (bot.game.dimension !== job.area.dimension) return finish('dimension changed')
  let p = job.targets[job.next]
  const advance = (peer = false, why) => {
    if (why) job.skipped ??= why
    if (peer) job.filled++
    job.deadline = null
    if (++job.next === job.targets.length) finish(job.placed + job.filled === job.next ? 'done' : (!job.tidy && job.skipped) || 'site or hand changed')
  }
  const peerFill = () => bot.game.dimension === job.area.dimension && bot.blockAt(p)?.name === 'dirt'
  while (peerFill()) {
    if (job.goal) { clearGoal(bot, ctx); restore(job) }
    advance(true)
    if (ctx.patch !== job) return
    p = job.targets[job.next]
  }
  const dirt = bot.inventory.items().find(item => item.name === 'dirt')
  if (!dirt) {
    if (!bot.openChest) return finish('out of dirt')
    job.seen ??= new Set()
    if (!job.supply) {
      const supply = require('../supply-chests')
      const dirtOnly = name => name === 'dirt'
      const pick = supply.nearest(bot, ctx, dirtOnly, 64, (_, k) => job.seen.has(k)) ||
        supply.nearest(bot, ctx, dirtOnly, 128, (c, k) => job.seen.has(k) || supply.sharedHope(ctx, c, dirtOnly) !== 2)
      if (!pick) return finish('out of dirt')
      job.supply = { ...pick, until: Date.now() + 30000 }
      job.deadline = null
    }
    const { c, k, until } = job.supply
    if (require('../supply-chests').distance(bot.entity.position, c) > 4 && Date.now() < until) {
      claimBody(bot, ctx, 'work', { noEditWalk: true })
      const key = 'patch-supply:' + k
      if (ctx.lastGoalKey !== key || !bot.pathfinder.goal) {
        job.goal = new goals.GoalNear(c.x, c.y, c.z, 2)
        issueGoal(bot, ctx, job.goal, key, false)
      }
      return
    }
    clearGoal(bot, ctx)
    job.seen.add(k)
    job.supply = null
    if (Date.now() >= until) return
    const active = () => ctx.patch === job && bot.game.dimension === job.area.dimension
    const need = Math.min(64, job.targets.length - job.next + (job.queuedDirt || 0))
    const { got } = await require('./packroom').withdrawFromChest(bot, ctx, 'dirt', need, c, active)
    if (got && active()) {
      job.seen.delete(k)
      console.log(`patch supply chest=${k} dirt=${got}`)
    }
    return
  }
  if (bot.entity.position.distanceTo(p.offset(0.5, 1, 0.5)) > 3) {
    job.deadline ??= Date.now() + 30000
    if (Date.now() > job.deadline) {
      clearGoal(bot, ctx)
      restore(job)
      return advance(false, 'out of reach')
    }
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
    if (peerFill()) return advance(true)
    if (bot.game.dimension !== job.area.dimension || bot.heldItem?.name !== 'dirt') return finish('site or hand changed')
    const cover = job.covers.get(p)
    const face = cover || job.flatGap ? sides.find(f => support(bot.blockAt(p.minus(f)))) : up
    if (!face) return advance()
    const ref = bot.blockAt(p.minus(face))
    const valid = () => {
      if (ctx.patch !== job || bot.game.dimension !== job.area.dimension || !air(bot.blockAt(p))) return false
      if (job.safeGround && !job.safeGround(bot, ctx, p)) return false
      if (job.flatGap) return !!job.safeGround && support(bot.blockAt(p.minus(face)))
      if (cover) return support(bot.blockAt(p.minus(face))) && enclosed(bot, cover.pit)
      const r = MAX_SPAN
      const local = { ...job.area, minX: p.x - r, maxX: p.x + r, minZ: p.z - r, maxZ: p.z + r }
      return dry(bot.blockAt(p.minus(up))) && survey(bot, local, job.approved).some(cell => cell.equals(p))
    }
    if (!valid()) return advance()
    await bot.placeBlock(ref, face, { canPlace: valid })
    if (ctx.patch !== job) return
    if (bot.game.dimension !== job.area.dimension) return finish('dimension changed')
    if (bot.blockAt(p)?.name !== 'dirt') return advance(false, 'placement unverified')
    job.placed++
    advance()
  } catch (_) {
    if (ctx.patch === job && peerFill()) return advance(true)
    if (ctx.patch === job) advance(false, 'placement failed')
  }
}

module.exports = { survey, rotateColumns, tick, cancel, MAX_SPAN, MAX_DEPTH }
