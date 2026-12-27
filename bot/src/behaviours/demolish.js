'use strict'

const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { claimBody } = require('../body')
const { scanBatch, scanOrder } = require('../demolition')
const { evacuate, isContainer } = require('../demolition-evacuation')
const { unload, plain } = require('../demolition-storage')
const { isStone } = require('../castle')
const { freeSlots } = require('../loot')
const { SCAFFOLD } = require('../litter')
const reach = require('../reach')
const { clearGoal, issueGoal } = require('./util')

const air = b => ['air', 'cave_air', 'void_air'].includes(b?.name)
const storageFailures = new Set(['need-chest-or-wood', 'no-storage-site', 'deposit-failed',
  'storage-unavailable', 'custom-storage-item'])
// 4fup: a storage failure never ends the strip; storage is retried this often.
const STORAGE_RETRY_MS = 60000
const PICKUP_INTERVAL_MS = 20000
// g7kc: the order outlives a death or a long detour: farther than TRAVEL_FAR
// from the site the bot walks back first; no closer for TRAVEL_STALL_MS ends it.
const TRAVEL_FAR = 40, TRAVEL_STALL_MS = 120000
// c4o4: a block that needs a tool the bot lacks sends it for one (pack
// materials, any known chest incl. the fleet's loot chests, craft, a tree)
// through the generic acquire for at most TOOL_MS before it gives up.
const TOOL_MS = 180000
const TIERS = ['stone_', 'wooden_', 'iron_', 'golden_', 'diamond_', 'netherite_']
const tier = n => { const i = TIERS.findIndex(t => n.startsWith(t)); return i < 0 ? TIERS.length : i }
function toolFor(bot, block) {
  const names = Object.keys(block.harvestTools || {}).map(id => bot.registry?.items?.[id]?.name).filter(Boolean)
  if (!names.length) return null
  names.sort((a, b) => tier(a) - tier(b))
  // Craft stone when the pack covers it; the gap chain walks the cheapest one (wood, never stone dug by hand).
  return { item: names.find(n => n.startsWith('wooden_')) || names[0], names, until: Date.now() + TOOL_MS }
}
// 1oks: craft where the bot stands (a perched body has noPath to a far table
// or chest): ctx.craftanyLocal makes craftany place its own table from the pack.
function local(ctx, fn) {
  const prev = ctx.craftanyLocal
  ctx.craftanyLocal = true
  try { return fn() } finally { ctx.craftanyLocal = prev }
}
// 1oks: a harvest tool this close to breaking is replaced while the pack can
// still craft one (stone first), unless the pack already holds a spare.
const WORN = 10
function wornSwap(bot, ctx, block) {
  const held = bot.heldItem
  const max = held?.maxDurability || bot.registry?.itemsByName?.[held?.name]?.maxDurability
  if (!block.harvestTools || !max || max - (held.durabilityUsed || 0) > WORN) return null
  if (bot.inventory.items().some(i => i !== held && (i.slot == null || i.slot !== held.slot) && block.harvestTools[i.type])) return null
  const t = toolFor(bot, block)
  const plan = t && local(ctx, () => require('./craftany').planCraft(bot, ctx, t.names, 1))
  if (!plan?.ok) return null
  console.log(`demolish tool ${held.name} worn (${max - (held.durabilityUsed || 0)} left), crafting ${plan.target}`)
  return { ...t, item: plan.target, own: true, worn: true }
}
const key = item => item.type + ':' + item.metadata
function counts(bot) {
  const result = new Map()
  for (const i of bot.inventory.items()) result.set(key(i), (result.get(key(i)) || 0) + i.count)
  return result
}

const at = s => new Vec3(...s.slice(1, -1).split(', ').map(Number))

// yurx: a build approach (pillar/bridge) records what the body places under
// or beside itself, so the job digs it back before finishing; a recorded
// cell that changes kind is no longer ours.
// shortcut: placement is inferred like litter.js (no bridge place event), so
// a player placing the same scaffold item at the bot's feet during the
// approach would be dug back; add a mod-side place event if seen.
function placed(bot, ctx, old, b) {
  const job = ctx.demolish
  const q = b?.position || old?.position
  if (!job || !q) return
  const k = String(q)
  if (job.stepNames.has(k)) {
    if (b?.name !== job.stepNames.get(k)) { job.steps.delete(k); job.stepNames.delete(k) }
    return
  }
  if (!job.build || !b || (old && !air(old)) || air(b) || !SCAFFOLD.test(b.name)) return
  if (!bot.inventory.items().some(i => i.name === b.name) && bot.heldItem?.name !== b.name) return
  const f = bot.entity.position.floored()
  if (Math.abs(q.x - f.x) <= 1 && Math.abs(q.z - f.z) <= 1 && q.y <= f.y && q.y >= f.y - 2) {
    job.steps.add(k)
    job.stepNames.set(k, b.name)
  }
}

function start(bot, area) {
  return { area, nextPickup: Date.now() + PICKUP_INTERVAL_MS, initial: counts(bot), removed: 0, deposited: 0, chests: [], evacuation: {},
    queue: [], next: 0, scaffolds: new Map(), steps: new Set(), skip: new Set(), skipDrops: new Set(),
    later: new Set(), stepNames: new Map(), avoid: new Map(), why: new Map(), stepRetry: new Set() }
}

function endBuild(ctx, job, result) {
  if (!job.build) return
  reach.done(ctx, at(job.build), result)
  job.build = null
}

function release(bot, ctx, job) {
  if (job.goal && bot.pathfinder.goal === job.goal) clearGoal(bot, ctx)
  for (const [mov, items] of job.scaffolds) mov.scafoldingBlocks = items
  job.scaffolds.clear()
  job.goal = null
}

// why (g7kc: 'death'): the body is gone, so its build approach and the
// cargo it carried go too.
function pause(bot, ctx, why) {
  const job = ctx.demolish
  if (!job) return
  if (why) {
    endBuild(ctx, job, 'fail:' + why)
    delete job.evacuation.cargo
  }
  release(bot, ctx, job)
  job.deadline = null
}

function cancel(bot, ctx) {
  const job = ctx.demolish
  if (!job) return
  job.team?.stop(job, bot)
  ctx.demolish = null
  endBuild(ctx, job, 'fail:cancelled')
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
    endBuild(ctx, job, 'fail:' + reason)
    release(bot, ctx, job)
    if (reason === 'done' && job.skip.size) reason = 'partial'
    if (job.steps.size && !reason.includes('step-remains')) {
      reason = (reason === 'done' ? 'incomplete' : reason) + '-step-remains'
      // fyak: name each own scaffold block left and why it was not dug back.
      console.log(`demolish steps left ${[...job.steps].map(k => k.replace(/[() ]/g, '') + ':' + (job.why.get(k) || 'not-reached')).join(' ')}`)
    }
    return { reason, removed: job.removed, deposited: job.deposited, chests: job.chests, left: job.skip.size, blocker: job.blocker }
  }
  if (!active()) return finish('dimension-changed')
  const here = bot.entity.position
  if (Math.max(site.minX - here.x, here.x - site.maxX, site.minZ - here.z, here.z - site.maxZ) > TRAVEL_FAR) {
    const cx = Math.floor((area.minX + area.maxX) / 2), cz = Math.floor((area.minZ + area.maxZ) / 2)
    const d = Math.round(Math.hypot(here.x - cx, here.z - cz))
    if (job.travelBest == null || d < job.travelBest) { job.travelBest = d; job.travelAt = Date.now() }
    if (Date.now() - job.travelAt > TRAVEL_STALL_MS) return finish('site-unreachable')
    claimBody(bot, ctx, 'work')
    if (ctx.lastGoalKey !== 'demolish:travel' || !job.goal || bot.pathfinder.goal !== job.goal) {
      job.goal = new goals.GoalNearXZ(cx, cz, 3)
      issueGoal(bot, ctx, job.goal, 'demolish:travel', false)
    }
    return
  }
  job.travelBest = null
  if (ctx.lastGoalKey === 'demolish:travel') release(bot, ctx, job)
  // Survival reach: 4.5 from the eyes to the block centre.
  const near = p => bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) <= 4.5
  // Yield instead of awaiting goto so combat and stop can interrupt travel.
  // A build approach (job.build) may pillar or bridge with scaffold; any
  // other walk edits nothing. noPath fails fast instead of waiting it out.
  function move(p, exact = false, budget = 30000) {
    if (!active()) return false
    const build = !exact && job.build === String(p)
    const id = 'demolish:' + exact + build + p
    // fyak: each target walks on its own budget (a storage fallback after a noPath must not inherit a spent one).
    if (job.moveId !== id) { job.moveId = id; job.deadline = null }
    job.deadline ??= Date.now() + (build ? 90000 : budget)
    if (Date.now() >= job.deadline) return false
    // The status is reset on issue, so noPath is this goal's verdict; a build
    // gets three ticks (a bridge may report one before towering starts).
    if (ctx.lastGoalKey === id && job.goal && bot.pathfinder.goal === job.goal && !bot.pathfinder.isMoving?.() &&
        ctx.lastPathStatus === 'noPath') {
      if (++job.noPath >= (build ? 3 : 1)) return false
    } else job.noPath = 0
    if (build) {
      for (const [mov, items] of job.scaffolds) mov.scafoldingBlocks = items
      job.scaffolds.clear()
    } else {
      for (const mov of [ctx.movements, bot.pathfinder.movements]) {
        if (!Array.isArray(mov?.scafoldingBlocks) || job.scaffolds.has(mov)) continue
        job.scaffolds.set(mov, mov.scafoldingBlocks)
        mov.scafoldingBlocks = []
      }
    }
    if (ctx.lastGoalKey !== id || !job.goal || bot.pathfinder.goal !== job.goal) {
      job.goal = exact ? new goals.GoalBlock(p.x, p.y, p.z) : new goals.GoalNear(p.x, p.y, p.z, 3)
      job.goal.build = build
      ctx.lastPathStatus = 'none' // the next verdict belongs to this goal
      job.noPath = 0
    }
    claimBody(bot, ctx, 'work', build ? { walk: true, demolishBuild: true } : { noEditWalk: true })
    if (ctx.lastGoalKey !== id || bot.pathfinder.goal !== job.goal) issueGoal(bot, ctx, job.goal, id, false)
    throw walking
  }
  // Chests this job or its fleet already filled are storage for everyone.
  const known = () => [...job.chests, ...(job.team?.chests?.() || [])].map(at)
  const controls = { active, move, known, avoid: job.avoid, route: job.storageRoute ??= {} }
  const noStore = reason => {
    job.noStorage = reason
    job.storageRetry = Date.now() + STORAGE_RETRY_MS
  }
  // Dry barriers float without support. Count each one as left, but keep
  // the reachable wall below. Liquids and all other blockers stop the column.
  // rest: the column under its top down to a blocker, dug when in reach.
  function pick(column) {
    const left = column.blocks.filter(b => {
      const k = String(b.position)
      if (b.blocker === 'liquid') return true // a previously dry barrier can become waterlogged
      if (job.skip.has(k)) return false
      if (b.name !== 'barrier' || b.blocker !== 'unbreakable') return true
      job.skip.add(k)
      job.why.set(k, 'barrier')
      job.blocker ??= b.position
      return false
    })
    const top = left[0]
    if (!top?.blocker) {
      const stop = left.findIndex(b => b.blocker)
      if (top) top.rest = left.slice(1, stop < 0 ? undefined : stop)
      return top
    }
    for (const b of column.blocks) {
      if (b.position.y <= top.position.y) { job.skip.add(String(b.position)); job.why.set(String(b.position), 'under-blocker') }
    }
    job.blocker = top.position
  }
  const width = area.radius * 2 + 1
  // The column's next top replaces whatever the queue held for it.
  function enqueue(column) {
    job.queue = job.queue.filter(b => b.position.x !== column.x || b.position.z !== column.z)
    const top = pick(column)
    if (top) job.queue.push(top)
    job.queue.sort((a, b) => b.position.y - a.position.y)
  }
  function rescan(p) {
    if (p.x < area.minX || p.x > area.maxX || p.z < area.minZ || p.z > area.maxZ) return true
    const column = scanBatch(bot, area, (p.x - area.minX) * width + p.z - area.minZ, 1).columns[0]
    if (!column.blocks) return false
    enqueue(column)
    return true
  }
  // A peer or a fall can clear a queued top before we get within dig
  // reach. Drop that snapshot now or every noPath re-arms a tower to air.
  function gone(p) {
    if (job.build === String(p)) endBuild(ctx, job, 'fail:target-gone')
    release(bot, ctx, job)
    job.deadline = null
    job.queue = job.queue.filter(q => !q.position.equals(p))
    if (!rescan(p)) return finish('unknown-block')
  }
  function skip(p, why = 'skipped') {
    if (job.build === String(p)) endBuild(ctx, job, 'fail:unreachable')
    job.skip.add(String(p))
    job.why.set(String(p), why)
    job.queue = job.queue.filter(b => !b.position.equals(p))
    job.deadline = null
    release(bot, ctx, job)
    rescan(p) // a lost top must not hide the reachable rest of its column
  }
  // Out of reach on foot: one build approach with scaffold, then left until
  // other digs change the way there (walls of the house around the bot).
  function unreachable(p, items) {
    if (job.build === String(p) || !items.some(i => SCAFFOLD.test(i.name))) {
      job.later.add(String(p))
      return skip(p, 'unreachable')
    }
    endBuild(ctx, job, 'fail:superseded')
    release(bot, ctx, job)
    job.deadline = null
    job.build = String(p)
    reach.arm(ctx, p)
  }
  // A container that cannot be emptied is one block, not the job; no storage
  // means digging on into the pack until it is full.
  function record(result, p) {
    delete job.storageRoute
    const total = counts(bot)
    // A spare chest or crafting supplies spent expanding storage must not
    // mask a later pickup of the same item from the ruins.
    for (const [id, count] of job.initial) {
      if ((total.get(id) || 0) < count) job.initial.set(id, total.get(id) || 0)
    }
    if (result.deposited) {
      job.deposited += result.deposited
      job.bank = result.position
      if (!job.chests.includes(String(result.position))) job.chests.push(String(result.position))
      job.deadline = null
    }
    const reason = result.reason
    if (!reason || ['progress', 'used-for-storage', 'inventory-full'].includes(reason)) return
    if (reason === 'deposit-pending') {
      job.noStorage = reason
      job.storageRetry = result.retryAt
      release(bot, ctx, job)
      return
    }
    if (storageFailures.has(reason)) {
      console.log(`demolish storage fail reason=${reason} at=${bot.entity.position.floored()}`)
      noStore(reason)
      if (reason === 'deposit-failed') job.storageRetry = Date.now() + 1000
      // Hold the receipts through storage backoff. A retry reconciles
      // them against the live pack before requesting another transfer.
      job.deadline = null
      release(bot, ctx, job)
      return
    }
    if (p && !['cancelled', 'storage-buffer'].includes(reason)) return skip(p, reason)
    return finish(reason)
  }
  let target = null
  if (!bot._demolishSteps && typeof bot.on === 'function') {
    bot._demolishSteps = true
    bot.on('blockUpdate', (old, b) => { try { placed(bot, ctx, old, b) } catch { /* tracking best-effort */ } })
  }

  try {
    const items = bot.inventory.items()
    const total = counts(bot)
    const slots = Math.min(freeSlots(bot), bot.inventory.emptySlotCount())
    if (slots <= 2) job.unloading = true
    if (slots >= 10) job.unloading = false
    const full = job.unloading
    if (full) job.groundPass = null
    const surplus = i => total.get(key(i)) - (job.initial.get(key(i)) || 0)
    // Deposits select by type and metadata, not slot. Never prioritize a
    // mixed type if the bridge could take a renamed stack in its place.
    const stone = (full || job.sweep || job.bank || job.haul) && items.filter(i => isStone(i.name) && surplus(i) > 0 &&
      !items.some(j => key(i) === key(j) && !plain(j))).sort((a, b) => b.count - a.count)[0]
    const recovered = stone || items.find(i => surplus(i) > 0 &&
      (!full || slots <= 2 || job.sweep || /_(planks|log)$/.test(i.name)))
    // A final transfer may settle after the window closes. Retry once
    // against fresh surplus only, never replay the earlier stack count.
    if (job.sweep && job.noStorage === 'deposit-pending' && recovered) {
      if (Date.now() < job.storageRetry) return
      job.sweepRetried = true
      job.noStorage = null
    }
    if (job.sweep && job.noStorage === 'deposit-failed' && recovered && !job.sweepRetried) {
      job.sweepRetried = true
      job.noStorage = null
    }
    if (job.noStorage && !job.sweep && Date.now() >= job.storageRetry) job.noStorage = null
    if (job.evacuation.cargo && !job.noStorage) {
      if (job.team && !job.team.acquire(job)) return
      return record(await evacuate(bot, ctx, site, job.evacuation.at, job.evacuation, controls))
    }
    // After cargo or a full-pack transfer, bank the remaining stone one
    // stack per tick while the same chest is in reach. A miss ends this visit.
    const bank = job.bank
    delete job.bank
    if (bank && stone && !full && !job.sweep && !job.noStorage) {
      if (job.team && !job.team.acquire(job)) return
      const count = Math.min(stone.count, surplus(stone))
      const result = await unload(bot, ctx, site, { ...stone, count }, { ...controls, onlyAt: bank })
      if (result.deposited) {
        console.log(`demolish bank extra ${stone.name} x${result.deposited} at=${bank}`)
        return record(result)
      }
      return
    }
    // A full pack with no storage keeps digging: drops stay on the floor and
    // storage is retried after STORAGE_RETRY_MS (and once more at the sweep).
    if (job.haul && (!stone || job.noStorage || full || job.sweep)) job.haul = false
    const item = (full || job.haul || (job.sweep && recovered)) && !job.noStorage &&
      (recovered || items.find(i => plain(i) && (isStone(i.name) || i.name === 'dirt' || /_(planks|log)$/.test(i.name)) &&
        items.some(other => other !== i && other.name === i.name) &&
        !items.some(other => key(i) === key(other) && !plain(other))))
    if (item) {
      const count = recovered ? Math.min(item.count, surplus(item)) : item.count
      if (job.team && !job.team.acquire(job)) return
      const result = await unload(bot, ctx, site, { ...item, count }, controls)
      if (job.haul && (result.deposited || result.reason !== 'progress')) job.haul = false
      return record(result)
    }
    if (full && slots > 2) job.unloading = false
    else if (full && !job.noStorage) noStore('inventory-full')
    if (job.tool) {
      claimBody(bot, ctx, 'work')
      const t = job.tool
      // A pack that covers the tool crafts it in place; else the generic acquire (chests, a tree), still crafting locally.
      const r = Date.now() >= t.until ? 'failed:timeout' : local(ctx, () => {
        t.own ??= require('./craftany').planCraft(bot, ctx, t.names, 1).ok
        if (!t.own) return require('./acquire').acquire(bot, ctx, t.item, 1, [], t.names)
        const c = require('./craftany')(bot, ctx, t.names, 1)
        return c === 'running' ? c : c?.done ? 'done' : 'failed:craft-' + (c?.fail || 'craft')
      })
      if (r === 'running') return
      console.log(`demolish tool ${t.item} ${r}${t.worn ? ' (worn swap)' : ''}`)
      // A failed swap leaves the worn tool in hand: dig on, the break takes the missing-tool path.
      if (r !== 'done' && t.worn) job.noSwap = true
      else if (r !== 'done') { job.noTool = true; bot.cancelMine?.() }
      job.tool = null
      return
    }
    // Each bot sweeps its own strip. Give ground piles priority over roof
    // scraps periodically, then chain short walks while already downstairs.
    const now = Date.now()
    const periodic = now >= job.nextPickup
    const supported = p => bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block'
    if (!job.drop && !full && (job.sweep || (!job.goal && !job.build && (job.groundPass || periodic || job.pickupCut !== job.removed)))) {
      let best = Infinity
      for (const [id, e] of Object.entries(bot.entities || {})) {
        if (e?.name !== 'item' || e.isValid === false || !e.position || job.skipDrops.has(id)) continue
        const p = e.position.floored()
        // Only pickup can cross the cut floor. Never dig down for loot.
        if (p.x < area.minX || p.x > area.maxX || p.z < area.minZ || p.z > area.maxZ ||
            p.y < area.minY - 3 || p.y > area.maxY) continue
        const distance = here.distanceTo(e.position)
        const local = distance <= 3 && Math.abs(p.y - Math.floor(here.y)) <= 1
        const ground = p.y <= area.minY + 1
        if (job.groundPass && (!ground || distance > 8 || now >= job.groundPass.until || !job.groundPass.left)) continue
        if (!job.groundPass && !job.sweep && !periodic && (!local || p.y < area.minY)) continue
        const differentTier = periodic && !job.sweep && job.drop && ground !== job.drop.ground
        if ((differentTier ? !ground : distance >= best) || !supported(p)) continue
        best = distance
        job.drop = { id, p, local, ground }
      }
      if (job.drop) {
        job.pickupCut = job.removed
        if (periodic && !job.sweep && !job.groundPass) {
          job.nextPickup = now + PICKUP_INTERVAL_MS
          if (job.drop.ground) job.groundPass = { until: now + 15000, left: 5 }
        }
        if (job.groundPass) job.groundPass.left--
      } else if (job.groundPass) {
        job.groundPass = null
        job.nextPickup = now + PICKUP_INTERVAL_MS
        job.haul = items.some(i => isStone(i.name) && plain(i) && surplus(i) >= 32)
        console.log(`demolish ground pass at=${here.floored()} haul=${job.haul}`)
        if (job.haul) return
      }
    }
    if (job.drop) {
      const { id, p, local } = job.drop
      const e = bot.entities?.[id]
      if (!full && e?.name === 'item' && e.isValid !== false && e.position?.floored().equals(p) && supported(p)) {
        const budget = job.sweep ? 10000 : local ? 4000 : 7000
        if (!move(p, true, job.groundPass ? Math.min(budget, job.groundPass.until - now) : budget)) {
          job.skipDrops.add(id)
          job.groundPass = null
        }
      }
      job.drop = null
      job.deadline = null
      release(bot, ctx, job)
      if (job.sweep || job.groundPass) return
    }
    if (job.sweep) return finish(job.noStorage && recovered ? job.noStorage : 'done')
    // job.next: the scan pass in progress (null = none). A pass runs one
    // batch per tick; what is in reach is dug at once, else the bot walks to
    // the highest top scanned so far (d6gd: no standing through a big pass).
    if (job.next === null && !job.queue.length) job.next = 0
    if (job.next !== null) {
      // Swarm reassignment can replace the strip between passes.
      if (job.next === 0) job.order = scanOrder(area, bot.entity.position)
      const batch = scanBatch(bot, area, job.next, undefined, job.order)
      for (const column of batch.columns) {
        if (!column.blocks) return finish(column.reason)
        enqueue(column)
      }
      job.next = batch.next
      if (job.next === null && !job.queue.length && job.later.size && job.removed !== job.laterAt) {
        job.laterAt = job.removed
        for (const s of job.later) job.skip.delete(s)
        job.later.clear()
        job.next = 0
        return
      }
      if (job.next === null && !job.queue.length) {
        // Own scaffold outside the strip (or left in it) goes before completion.
        for (const s of [...job.steps].map(at).sort((a, b) => b.y - a.y)) {
          const b = bot.blockAt(s), name = job.stepNames.get(String(s))
          if (air(b) || (name && b.name !== name)) { // gone or replaced: not ours
            job.steps.delete(String(s))
            job.stepNames.delete(String(s))
          } else if (!job.queue.some(q => q.position.x === s.x && q.position.z === s.z)) {
            const k = String(s)
            // fyak: a skipped own step gets one more try once the strip is done (never under a liquid).
            if (job.skip.has(k) && !job.stepRetry.has(k) && job.why.get(k) !== 'under-blocker') { job.stepRetry.add(k); job.skip.delete(k) }
            if (!job.skip.has(k)) job.queue.push({ position: s, name: b.name, stateId: b.stateId })
          }
        }
        if (!job.queue.length) {
          if (Date.now() < (job.settle || 0)) return
          job.skipDrops.clear()
          job.sweep = true
          job.sweepRetried = false
          job.noStorage = null // one last storage try for what the strip yielded
          return
        }
      }
    }
    if (job.build) {
      const p = at(job.build)
      if (air(bot.blockAt(p))) return gone(p)
    }
    const under = bot.entity.position.floored().offset(0, -1, 0)
    const foot = bot.blockAt(under)
    // In reach first, highest first: a top, else the highest block under a
    // far top (the top is not its support), else step down own scaffold.
    const rest = job.queue.flatMap(q => q.rest || []).filter(b => near(b.position) && !b.position.equals(under)).sort((a, b) => b.position.y - a.position.y)
    target = job.queue.find(q => near(q.position)) || rest[0] ||
      (!job.build && job.steps.has(String(under)) && !job.skip.has(String(under)) && !air(foot) && { position: under, name: foot.name, stateId: foot.stateId }) ||
      job.queue[0]
    if (!target) return
    const p = target.position
    if (!near(p)) {
      if (air(bot.blockAt(p))) return gone(p)
      if (!move(p)) return unreachable(p, items)
    }
    release(bot, ctx, job)
    const block = bot.blockAt(p)
    const valid = () => {
      const current = bot.blockAt(p)
      return active() && near(p) && current?.name === target.name && current.stateId === target.stateId
    }
    const forget = () => { job.queue = job.queue.filter(q => q !== target); if (!rescan(p)) return finish('unknown-block') }
    if (!valid()) return forget()
    const tool = bot.pathfinder.bestHarvestTool?.(block)
    if (tool) await bot.equip(tool, 'hand')
    // Per-block problems skip that block; a changed block is rescanned.
    if (!valid()) return forget()
    const harvest = () => !block.harvestTools || !!block.harvestTools[bot.heldItem?.type]
    if (!harvest()) {
      if (!job.noTool && (job.tool = toolFor(bot, block))) {
        require('./stockpile').rememberChests(ctx, known()) // the fleet's loot chests are material too
        console.log(`demolish needs ${job.tool.item} for ${block.name} at ${p}`)
        return
      }
      // A helper hands its strip back at once (the leader or a later pass has the tool), not block by block.
      if (job.team?.i) return finish('no-tool')
      return skip(p, 'no-tool')
    }
    if (!job.noSwap && !job.noTool && (job.tool = wornSwap(bot, ctx, block))) return
    if (isContainer(block.name)) {
      if (job.noStorage) { job.later.add(String(p)); return skip(p, 'no-storage') }
      if (job.team && !job.team.acquire(job)) return
    }
    // Pending cargo outlives a skipped source block.
    const evacuation = job.noStorage ? {} : job.evacuation
    evacuation.at = p
    const result = await evacuate(bot, ctx, site, p, evacuation, controls)
    if (!result.ready) return record(result, p)
    if (!valid() || !harvest()) return forget()
    // g7kc: never dig a block the body stands on (its footprint, not only the
    // floored cell) over 3 empty cells (a fall of 4+ hurts); retried once the bot stands elsewhere.
    const feet = bot.entity.position
    const support = p.y === Math.floor(feet.y) - 1 && Math.abs(p.x + 0.5 - feet.x) < 0.8 && Math.abs(p.z + 0.5 - feet.z) < 0.8
    if (support && [1, 2, 3].every(k => bot.blockAt(p.offset(0, -k, 0))?.boundingBox !== 'block')) {
      job.later.add(String(p))
      return skip(p, 'over-drop')
    }
    // A dig in mid-air runs 5x slower (prod: 67 ticks for planks) and can drop
    // the body; wait a few ticks for footing.
    if (bot.entity.onGround === false && !bot.entity.isInWater && (job.airborne = (job.airborne || 0) + 1) < 5) return
    job.airborne = 0
    const own = job.steps.has(String(p)) // the air update may drop it before dig resolves
    job.digging = true
    try { await bot.dig(block, undefined, undefined, valid) } finally { job.digging = false }
    if (!active()) return
    if (!air(bot.blockAt(p))) return skip(p, 'dig-failed')
    target = null
    if (job.build === String(p)) endBuild(ctx, job, 'ok')
    job.steps.delete(String(p))
    job.stepNames.delete(String(p))
    if (!own) job.removed++
    job.deadline = null
    job.settle = Date.now() + 1500
    job.queue = job.queue.filter(q => !q.position.equals(p))
    if (!rescan(p)) return finish('unknown-block')
  } catch (error) {
    if (error === walking) return
    if (target && active()) return skip(target.position, 'error')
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
