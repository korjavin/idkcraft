'use strict'

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const litter = require('../litter')
const { stepDone, stepFailed } = require('../step')
const { firstSapling, isSaplingName } = require('./harvest')
const treeWork = require('./tree-work')
const { worldDimensionKey } = require('../memory-location')
const fleet = require('../fleet-castle')
const castle = require('../castle')
const { solidBelow, clearGoal, issueGoal, denyReason, protectedReason, isOwnPlaced, isTreeLog, say, structureOwner, inHouseFootprint, BUILT_ONLY } = require('./util')
const { withChest, INTERACT_REACH } = require('./packroom')
const reach = require('../reach')
const { carried, requirement } = require('./toolprep')
const {
  HAZARDS, WOOD, OFF_HAND_SLOT, plankFor, storageChests, findChestSpot, placeStorageBlock,
  plankRecipe, storageBufferItem, storageStation, storageRecipe, chestCapacity, restoreStorageCursor,
} = require('./field-storage')

const BATCH_LOGS = 8
const WALK_MS = 20000
const PICKUP_MS = 12000
const STANCE_MS = 8000
const PIT_GRACE_MS = 3000
const SWEEP_MS = 8000
const TIDY_SWEEP_MS = 10000
const DECAY_WAIT_MS = 5000
const SWEEP_INTERVAL_MS = 20000
const PROGRESS_MS = 60000
const PILLAR_PLANKS = 8
const PLACE_ATTEMPTS = 4
const NEW_CHESTS_PER_BATCH = 2
const ROOM_TARGET = 4
const MAX_RADIUS = 64
const LOCAL_RADIUS = 16
const RADIUS_USAGE = `try: deforest 8 (radius 1–${MAX_RADIUS})`

function count(bot, name) {
  return bot.inventory.items().reduce((n, item) => n + (item.name === name ? item.count : 0), 0)
}

const key = p => `${p.x},${p.y},${p.z}`
const N26 = []
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) N26.push([dx, dy, dz])

// Start with validated trunks. Follow connected wood beyond the seed box,
// admitting bare branch interiors only on a path to wild foliage.
const wild = b => {
  let props = null
  try { props = b.getProperties?.() } catch (_) { props = null }
  return String(props?.persistent) !== 'true' // placed leaves are decor
}

// Sky above a floating tip is only acceptable with two matching, directly
// supported wild leaves and no other contact. Recheck after walking/equipping.
function detachedTip(bot, block) {
  const p = block.position
  if (!block.name.endsWith('_log') || bot.blockAt(p.offset(0, -1, 0))?.name !== 'air' ||
      bot.blockAt(p.offset(0, 1, 0))?.name !== 'air') return false
  let leaves = 0
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const side = bot.blockAt(p.offset(dx, 0, dz))
    if (side?.name === 'air') continue
    if (side?.name !== block.name.replace(/_log$/, '_leaves')) return false
    const props = side.getProperties?.()
    if (String(props?.persistent) !== 'false' || Number(props.distance) !== 1) return false
    leaves++
  }
  return leaves >= 2
}

function targets(bot, wood, point, maxDistance, { minX, maxX, minZ, maxZ, minY, maxY }, flood = { minX, maxX, minZ, maxZ }, job, ctx) {
  const out = []
  const seen = new Set()
  const queue = []
  const remnants = [], detached = []
  const trunk = p => [1, -1].some(dy => WOOD.test(bot.blockAt(p.offset(0, dy, 0))?.name || ''))
  const inSeed = p => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ
  const inXZ = p => p.x >= flood.minX && p.x <= flood.maxX && p.z >= flood.minZ && p.z <= flood.maxZ
  const accept = (p, block) => {
    seen.add(key(p))
    out.push({ pos: p, name: block.name })
    queue.push(p)
  }
  for (const p of bot.findBlocks({ point, matching: wood, maxDistance, count: 65536 })) {
    if (!inSeed(p) || p.y < minY || p.y > maxY || seen.has(key(p))) continue
    const block = bot.blockAt(p)
    if (!block) continue
    if (!isTreeLog(bot, block)) {
      if (detachedTip(bot, block)) detached.push({ pos: p, name: block.name, detached: true })
      continue // A detached tip is never a seed for further expansion.
    }
    // A leaf-capped tip can itself qualify as a remnant. Flood from trunks
    // first so that tip cannot hide the bare span connecting it to a tree.
    if (trunk(p)) accept(p, block)
    else remnants.push({ pos: p, name: block.name })
  }
  const leafy = p => N26.some(([dx, dy, dz]) => {
    const b = bot.blockAt(p.offset(dx, dy, dz))
    return b?.name?.endsWith('_leaves') && wild(b)
  })
  const support = block => job?.supports?.get(key(block.position))?.name === block.name && isOwnPlaced(ctx, block)
  // A branch hangs in the crown; a log resting on ground, planks or stone is a build.
  const floating = p => {
    const below = bot.blockAt(p.offset(0, -1, 0))
    return !below || below.boundingBox === 'empty' || WOOD.test(below.name) || below.name.endsWith('_leaves') || support(below)
  }
  // A log touching player-craft blocks (planks, glass, doors, fences...) is a
  // build (beam, lintel, eave): never a branch, and the flood stops there.
  const crafted = p => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    .some(([dx, dy, dz]) => {
      const q = p.offset(dx, dy, dz)
      const block = bot.blockAt(q)
      if (!BUILT_ONLY.test(block?.name || '')) return false
      return !support(block)
    })
  // isTreeLog can see only 32 blocks up. Restore the base of taller
  // validated columns, without seeding unrelated wood above the survey.
  for (let i = 0; i < queue.length; i++) {
    const p = queue[i].offset(0, -1, 0)
    if (p.y < minY || seen.has(key(p))) continue
    const block = bot.blockAt(p)
    if (block && WOOD.test(block.name) && !crafted(p)) accept(p, block)
  }
  const pending = new Map()
  for (let i = 0; i < 8192; i++) {
    if (i === queue.length) {
      for (const t of remnants) if (!seen.has(key(t.pos)) && !crafted(t.pos)) accept(t.pos, t)
      if (i === queue.length) break
    }
    const at = queue[i]
    for (const [dx, dy, dz] of N26) {
      const p = at.offset(dx, dy, dz)
      if (seen.has(key(p)) || !inXZ(p) || p.y < minY - 16 || p.y > maxY + 48) continue
      seen.add(key(p))
      const block = bot.blockAt(p)
      if (!block || !WOOD.test(block.name) || !floating(p) || crafted(p)) continue
      const depth = (pending.get(key(at))?.depth || 0) + 1
      if (!leafy(p)) {
        if (depth < 8) {
          pending.set(key(p), { pos: p, name: block.name, parent: at, depth })
          queue.push(p)
        }
        continue
      }
      accept(p, block)
      for (let link = pending.get(key(at)); link; link = pending.get(key(link.parent))) {
        pending.delete(key(link.pos))
        out.push({ pos: link.pos, name: link.name })
      }
    }
  }
  for (const t of detached) if (!seen.has(key(t.pos)) && !crafted(t.pos)) out.push(t)
  // Taint the beam: from each log touching craft blocks, along horizontal
  // log runs that are no trunk (no log right above or below), seeds included.
  const built = new Set()
  const done = new Set()
  for (const t of out) {
    if (done.has(key(t.pos)) || trunk(t.pos)) continue
    const run = [t.pos]
    done.add(key(t.pos))
    let isBuilt = false
    for (let i = 0; i < run.length && run.length < 512; i++) {
      if (crafted(run[i])) isBuilt = true
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const p = run[i].offset(dx, 0, dz)
        if (done.has(key(p)) || !WOOD.test(bot.blockAt(p)?.name || '') || trunk(p)) continue
        done.add(key(p))
        run.push(p)
      }
    }
    if (isBuilt) for (const p of run) built.add(key(p))
  }
  return built.size ? out.filter(t => !built.has(key(t.pos))) : out
}

function surveyChunks(bounds) {
  const chunks = []
  for (let x = Math.floor(bounds.minX / 16) * 16; x <= bounds.maxX; x += 16) {
    for (let z = Math.floor(bounds.minZ / 16) * 16; z <= bounds.maxZ; z += 16) {
      const minX = Math.max(x, bounds.minX), maxX = Math.min(x + 15, bounds.maxX)
      const minZ = Math.max(z, bounds.minZ), maxZ = Math.min(z + 15, bounds.maxZ)
      const point = new Vec3(Math.floor((minX + maxX) / 2), bounds.minY + 22, Math.floor((minZ + maxZ) / 2))
      chunks.push({ minX, maxX, minZ, maxZ, minY: bounds.minY, maxY: bounds.maxY, point })
    }
  }
  return chunks
}

function snapshot(bot) {
  const base = new Map()
  for (const item of bot.inventory.items()) base.set(item.name, (base.get(item.name) || 0) + item.count)
  return base
}

// Session-only proof survives stop and replacement orders. The one world
// listener retains no job and invalidates replacements even while stopped.
const confirmed = new WeakMap()

function prepare(bot, center, radius, unloaded = false, tidy = null, tree = null) {
  const wood = Object.values(bot.registry.blocksByName).filter(b => WOOD.test(b.name)).map(b => b.id)
  if (!tree && !tidy && !wood.length) return 'no trees found in that area'
  const bounds = tidy?.area || { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius,
    minY: center.y - 12, maxY: center.y + 32 }
  // Keep the immediate answer for small, loaded orders. Larger or unloaded
  // clearings may span chunks not sent to the bot until it walks closer.
  const survey = !tidy && (radius > LOCAL_RADIUS || unloaded) ? surveyChunks(bounds) : []
  const supports = new Map()
  for (const [id, entry] of confirmed.get(bot) || []) {
    const { pos, dimension, column } = entry
    if (dimension !== bot.game?.dimension || column && (!column.deref() || column.deref() !== bot.world?.getColumnAt?.(pos))) {
      confirmed.get(bot).delete(id)
      continue
    }
    if ((!tidy || (pos.y >= bounds.minY && pos.y <= bounds.maxY)) && Math.abs(pos.x - center.x) <= radius && Math.abs(pos.z - center.z) <= radius) {
      supports.set(id, { ...entry, tries: 0, waits: 0, until: null, retired: false })
    }
  }
  const logs = tree ? tree.logs.map(pos => ({ pos, name: tree.name })) : tidy ? tidy.targets.slice() : survey.length ? [] : targets(bot, wood, center, 48, bounds, bounds, { supports }, bot._tickerCtx)
  if (!tree && !tidy && !survey.length && !logs.length && !supports.size) return 'no trees found in that area'
  const storage = tidy || tree ? [] : storageChests(bot, center, 32, 32)
  const base = snapshot(bot)
  console.log(`${tree ? 'tree' : tidy ? 'tidy' : 'deforest'} start r=${radius} logs=${logs.length} chunks=${survey.length}`)
  return { tree, noStorage: !!tree, tidy, logs, survey, supports, logTypes: wood, unseen: 0, storage, base, wood: new Set(), cut: 0, stored: 0, used: 0, missed: 0, batch: 0, chestIndex: 0,
    bounds, center, radius, members: new Set(logs.map(t => key(t.pos))), felled: [], deferred: [], pass: 1, passCut: 0, emptyPasses: 0,
    leaves: 0, errs: {}, debris: [], scaffold: [], scaffoldSets: [], surveyed: new Set() }
}

function remember(job, logs) {
  for (const t of logs) job.members.add(key(t.pos))
  return logs
}

// Pillar rung: harvested planks join the pathfinder scaffold set (on v2 the
// bridge pushes it as Baritone acceptableThrowawayItems) only for this walk;
// watchSupports tracks placements independently of that temporary list.
// The reach window (reach.js) also lets v2 swap the planks into the hotbar
// (body.js allowInventory) and lifts the place vetoes around the column.
function scaffold(bot, ctx, job, on, pos) {
  if (!on) {
    for (const [m, id] of job.scaffold) { const i = m.scafoldingBlocks.indexOf(id); if (i >= 0) m.scafoldingBlocks.splice(i, 1) }
    job.scaffold = []
    if (job.reachAt) { reach.done(ctx, job.reachAt, job.reachResult || 'fail:deforest-left'); job.reachAt = null; job.reachResult = null }
    job.endPillar?.()
    return
  }
  const sets = [...new Set([ctx.movements, bot.pathfinder?.movements].filter(m => Array.isArray(m?.scafoldingBlocks)))]
  for (const item of bot.inventory.items()) {
    const id = item.name.endsWith('_planks') && bot.registry.itemsByName[item.name]?.id
    if (id == null || id === false) continue
    for (const m of sets) if (!m.scafoldingBlocks.includes(id)) { m.scafoldingBlocks.push(id); job.scaffold.push([m, id]) }
  }
  if (pos && !job.reachAt) { job.reachAt = pos; reach.arm(ctx, pos) }
}

// The native bridge and Mineflayer both acknowledge a particular placement.
// Never adopt litter's proximity guesses, even for default throwaway items.
function watchSupports(bot, ctx, job) {
  if (!bot.on || job.unwatch) return
  if (!confirmed.has(bot)) {
    const ledger = new Map()
    confirmed.set(bot, ledger)
    bot.on('blockUpdate', (old, block) => {
      const pos = block?.position || old?.position
      if (pos && old?.name !== block?.name) {
        ledger.delete(key(pos))
        ctx.deforest?.supports?.delete(key(pos))
      }
    })
  }
  const ledger = confirmed.get(bot)
  const placed = (old, block) => {
    // The pathfinder's final jump can acknowledge after clearGoal runs.
    if (ctx.deforest !== job || job.paused || !job.walk || (ctx.lastGoalKey && !ctx.lastGoalKey.startsWith('deforest:')) ||
        old?.boundingBox !== 'empty' || !block?.position || !litter.SCAFFOLD.test(block.name)) return
    const pos = block.position
    const name = block.name
    const column = bot.world?.getColumnAt?.(pos)
    if (!job.supports.has(key(pos))) job.supportsPlaced = (job.supportsPlaced || 0) + 1
    job.supports.set(key(pos), { pos, name, dimension: bot.game?.dimension, column: column && new WeakRef(column), tries: 0 })
    ledger.set(key(pos), job.supports.get(key(pos)))
    litter.markOwn(ctx, key(pos), name)
  }
  bot.on('nativeBlockPlaced', placed)
  bot.on('blockPlaced', placed)
  job.unwatch = () => {
    bot.removeListener('nativeBlockPlaced', placed)
    bot.removeListener('blockPlaced', placed)
  }
}

function occupied(bot, pos) {
  const others = [...Object.values(bot.entities || {}), ...Object.values(bot.players || {}).map(p => p.entity)]
  return others.some(e => {
    if (!e?.position || e === bot.entity || e.id != null && e.id === bot.entity.id || e.getDroppedItem?.()) return false
    const p = e.position
    const width = 0.5 + (e.width || 0.6) / 2
    return Math.abs(p.x - pos.x - 0.5) < width && Math.abs(p.z - pos.z - 0.5) < width &&
      p.y >= pos.y && p.y <= pos.y + 2
  })
}

// Canopy walks can leave a player or the bot standing on the next leaf.
function leafSafe(bot, ctx, job, b) {
  const p = b?.position
  const feet = bot.entity.position
  return p && b.name.endsWith('_leaves') && wild(b) && !isOwnPlaced(ctx, b) &&
    p.x >= job.bounds.minX && p.x <= job.bounds.maxX && p.z >= job.bounds.minZ && p.z <= job.bounds.maxZ &&
    !(Math.abs(feet.x - p.x - 0.5) < 0.8 && Math.abs(feet.z - p.z - 0.5) < 0.8 && feet.y >= p.y + 1) &&
    !occupied(bot, p) && !denyReason(bot, b, ctx) && bot.canDigBlock(b)
}

// Descend one cell per observed landing. Never tunnel through a capped
// column or remove the floor under another player. Revisit skipped cells
// on subsequent walks and at finish, without building a new access tower.
function tidySupports(bot, ctx, job, now) {
  if (!job.supports?.size) return false
  for (const entry of [...job.supports.values()].sort((a, b) => b.pos.y - a.pos.y)) {
    const { pos, name, column, dimension } = entry
    const sameWorld = () => dimension === bot.game?.dimension &&
      (!column || column.deref() && column.deref() === bot.world?.getColumnAt?.(pos))
    if (!sameWorld()) continue
    const b = bot.blockAt(pos)
    if (!b) continue
    if (b.name !== name || !isOwnPlaced(ctx, b)) {
      job.supports.delete(key(pos))
      confirmed.get(bot)?.delete(key(pos))
      continue
    }
    const safe = () => {
      if (ctx.deforest !== job || job.paused || job.supports.get(key(pos)) !== entry ||
          !sameWorld() ||
          bot.blockAt(pos)?.name !== name || !isOwnPlaced(ctx, b) || !bot.canDigBlock(b) || occupied(bot, pos) ||
          bot.blockAt(pos.offset(0, 1, 0))?.name !== 'air' || litter.planned(ctx, pos, name)) return false
      // Dense leaves can wall in the return through a canopy. A confirmed
      // ladder cell directly below is a landing, not a new hole.
      const deny = denyReason(bot, b, ctx)
      if (deny && !(deny === 'below-feet' && job.tidy && job.supports.has(key(pos.offset(0, -1, 0))) &&
          !protectedReason(bot, b, ctx) && bot.entity.position.floored().equals(pos.offset(0, 1, 0)))) return false
      const feet = bot.entity.position
      if (Math.abs(feet.x - pos.x - 0.5) >= 0.8 || Math.abs(feet.z - pos.z - 0.5) >= 0.8) return true
      return bot.entity.onGround !== false && Math.abs(feet.y - pos.y - 1) <= 0.05 && solidBelow(bot, pos)
    }
    // A fast brain can tick in the middle of the one-block fall. Give
    // gravity a bounded chance to settle before walking off to bank.
    const feet = bot.entity.position
    if (Math.floor(feet.x) === pos.x && Math.floor(feet.z) === pos.z && feet.y >= pos.y + 0.9 && feet.y <= pos.y + 2.5 &&
        (bot.entity.onGround === false || feet.y > pos.y + 1.05) &&
        (entry.waits = (entry.waits || 0) + 1) <= 3) return true
    if (entry.tries >= 3) continue
    if (!safe()) {
      // Banking can strand a confirmed support. Return once without building
      // another tower, then reapply every ownership and safety check above.
      if (now != null && !entry.retired && !bot.canDigBlock(b) && !occupied(bot, pos) &&
          bot.blockAt(pos.offset(0, 1, 0))?.name === 'air' && !denyReason(bot, b, ctx)) {
        entry.until ??= now + WALK_MS
        if (now < entry.until && walk(bot, ctx, job, pos, 3, 'deforest:tidy:' + key(pos), now)) return true
        entry.retired = true
        clearGoal(bot, ctx)
      }
      continue
    }
    clearGoal(bot, ctx)
    entry.tries = (entry.tries || 0) + 1
    run(bot, ctx, job, 'dig', async () => {
      try {
        if (job.tidy) {
          const req = requirement(b)
          const tool = req && carried(bot, req)
          if (tool && bot.heldItem?.name !== tool.name) {
            try { await bot.equip(tool, 'hand') } catch (_) { /* use the current tool */ }
            if (!safe()) return
          }
        }
        if (bot.supportsGuardedDig) {
          // dig.guarded rejects even the local player over the target.
          // For a one-cell descent use tidy's post-equip, post-pause guard.
          const under = Math.abs(feet.x - pos.x - 0.5) < 0.8 && Math.abs(feet.z - pos.z - 0.5) < 0.8
          const guard = under ? undefined : { dimension, expectedStateId: b.stateId, consume: safe }
          await bot.dig(b, true, undefined, safe, guard)
        } else {
          await bot.lookAt?.(pos.offset(0.5, 0.5, 0.5), true)
          if (safe()) await bot.dig(b, 'ignore')
        }
      } catch (e) { console.log(`deforest support dig ${key(pos)} ${e.message}`) }
      if (ctx.deforest === job && bot.blockAt(pos)?.name === 'air') {
        job.debris.push({ pos, name })
        job.supportsRemoved = (job.supportsRemoved || 0) + 1
        if (job.tidy && job.supportsRemoved % 8 === 1) reportSupports(job)
      }
    })
    return true
  }
  return false
}

function reportSupports(job) {
  if (!job.supports || !job.debris) return
  console.log(`deforest supports placed=${job.supportsPlaced || 0} removed=${job.supportsRemoved || 0} remaining=${job.supports.size}`)
}

function cancel(bot, ctx) {
  if (!ctx?.deforest) return
  scaffold(bot, ctx, ctx.deforest, false)
  ctx.deforest.unwatch?.()
  reportSupports(ctx.deforest)
  ctx.deforest = null
  if (ctx.lastGoalKey?.startsWith('deforest:')) clearGoal(bot, ctx)
  if (ctx.deforestFlight === 'dig' && bot.targetDigBlock) bot.stopDigging?.()
}

function pause(ctx, bot) {
  if (!ctx.deforest) return
  ctx.deforest.paused = true
  if (ctx.deforestFlight === 'dig' && bot?.targetDigBlock) bot.stopDigging?.()
  // The preempting step must not spend the pillar planks; the rung re-arms on resume.
  scaffold(null, ctx, ctx.deforest, false)
}

function startTree(bot, ctx, plan) {
  if (!plan || ctx.deforest || ctx.deforestFlight || !bot.canDigBlock || !bot.registry?.blocksByName) return false
  const tree = treeWork.enqueue(ctx, plan, bot)
  if (tree.retryAt > Date.now()) return false
  const job = prepare(bot, treeWork.base(tree), 12, false, null, tree)
  if (typeof job === 'string') return false
  clearGoal(bot, ctx)
  if (plan.entrance) job.crown = { cells: plan.entrance, tries: 0, until: Date.now() + SWEEP_MS }
  ctx.deforest = job
  return true
}

// Called only after the ladder has recovered its temporary supports and swept
// the drops. An unloaded or deferred branch still counts as unfinished.
function finishTree(bot, ctx, job, now) {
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
    } else treeWork.remove(ctx, tree)
    if (job.treeStep !== undefined) {
      if (result === 'retry') stepFailed(ctx, 'tree-retry', job.treeStep)
      else stepDone(ctx, job.treeStep)
    }
    if (job.supplyUntil) clearGoal(bot, ctx)
    cancel(bot, ctx)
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

function finish(bot, ctx, job, now) {
  if (tidySupports(bot, ctx, job, now)) { job.finishing = true; return }
  if (sweepDrops(bot, ctx, job, now, false, true)) { job.finishing = true; return }
  if (job.tree) {
    job.finishing = true
    return finishTree(bot, ctx, job, now)
  }
  if (ctx.lastGoalKey?.startsWith('deforest:')) clearGoal(bot, ctx)
  const supports = job.supports?.size || 0
  const unverified = bot.supportsNativePlacement === false && job.walk
  if (supports) console.log('deforest supports left at ' + [...job.supports.keys()].join(' '))
  cancel(bot, ctx)
  if (job.tidy) return job.tidy.afterCuts(job, supports)
  const left = [...job.logs, ...job.deferred, ...(job.left || [])]
  const remaining = left.length
  const used = job.used ? `, used ${job.used} planks for storage` : ''
  const raw = job.storedLogs ? ` and ${job.storedLogs} logs` : ''
  const unseen = job.unseen + job.survey.length
  const saplings = bot.inventory.items().filter(i => i.name.endsWith('_sapling'))
    .reduce((n, i) => n + i.count, 0) - [...job.base].reduce((n, [name, c]) => n + (name.endsWith('_sapling') ? c : 0), 0)
  console.log(`deforest end cut=${job.cut} left=${remaining} leaves=${job.leaves} saplings=${Math.max(0, saplings)}${remaining ? ' at ' + left.map(t => key(t.pos)).join(' ') : ''}`)
  const debris = job.uncollected || 0
  const cleanup = (debris ? `, ${debris} visible drops left` : '') +
    (job.leavesLeft ? `, ${job.leavesLeft} wild ${job.leavesLeft === 1 ? 'leaf' : 'leaves'} left at sweep` : '')
  say(bot, `deforest ${remaining || unseen || supports || unverified || debris || job.full ? 'partly complete' : 'done'} — cut ${job.cut}, stored ${job.stored} planks${raw}${used}${cleanup}${job.full ? ', inventory full' : ''}${unverified ? ', old bridge: support cleanup unverified' : ''}${supports ? `, ${supports} support${supports === 1 ? '' : 's'} left (positions in the log)` : ''}${remaining ? `, ${remaining} logs left (positions in the log)` : ''}${job.missed ? `, ${job.missed} log pickups not confirmed at cut` : ''}${unseen ? `, ${unseen} chunks not surveyed` : ''}`)
}

function logLine(t, rung, result) {
  console.log(`deforest log ${t.pos.x} ${t.pos.y} ${t.pos.z} rung=${rung} result=${result}`)
}

function walk(bot, ctx, job, p, range, key, now, goal = new goals.GoalNear(p.x, p.y, p.z, range), ms = WALK_MS) {
  const pos = bot.entity.position
  const dist = pos.distanceTo(p.offset(0.5, 0, 0.5))
  if (job.walk?.key !== key) job.walk = { key, dist, at: now }
  if (dist < job.walk.dist - 0.5) job.walk = { ...job.walk, dist, at: now }
  if (now - job.walk.at >= ms) return false
  // A terminal canopy noPath can release this stance once pit escape
  // has had its chance. Never spend the previous goal's verdict here.
  const stance = process.env.BOT_BODY === 'baritone' && key.startsWith('deforest:stance:')
  if (stance && ctx.lastGoalKey === key && job.walk.goal && job.walk.goal === bot.pathfinder.goal &&
      ctx.lastPathStatus === 'noPath' && now - job.walk.at >= PIT_GRACE_MS) return false
  if (ctx.lastGoalKey !== key || !bot.pathfinder.goal) {
    const pillar = key.startsWith('deforest:pillar:')
    if (pillar) {
      // Cancel the old no-edit path before granting placement to this one.
      clearGoal(bot, ctx)
      job.pillarGoal = goal
      job.endPillar = () => {
        job.pillarGoal = job.endPillar = null
        if (bot.pathfinder.goal === goal) clearGoal(bot, ctx)
        if (ctx.body?.owner === 'deforest') require('../body').claimBody(bot, ctx, 'deforest')
      }
    } else {
      if (job.pillarGoal) scaffold(bot, ctx, job, false)
      goal.tidyWalk = true
    }
    require('../body').claimBody(bot, ctx, 'deforest', pillar ? { pillarGoal: goal } : { noEditWalk: true })
    if (stance) {
      job.walk.goal = goal
      ctx.lastPathStatus = 'none'
    }
    issueGoal(bot, ctx, goal, key, false)
  }
  return true
}

function run(bot, ctx, job, kind, action) {
  ctx.deforestFlight = kind
  const active = () => ctx.deforest === job
  void action(active).then(() => { job.errs[kind] = 0 }, (error) => {
    if (!active()) return
    // Never end on an error (h0lo.69): the next tick re-reads the world and
    // retries; the third in a row moves that action to its next rung.
    const n = job.errs[kind] = (job.errs[kind] || 0) + 1
    console.log(`deforest ${kind} error ${error?.message || error} n=${n}`)
    if (n < 3) return
    job.errs[kind] = 0
    if (kind === 'dig') {
      const t = job.target
      if (t) {
        logLine(t, t.rung || 'a', 'dig-error')
        job.deferred.push({ pos: t.pos, name: t.name, detached: t.detached })
        job.logs = job.logs.filter(x => x !== t)
        job.target = null
      } else job.leafQueue?.shift()
    } else storageFallback(bot, ctx, job, kind)
  }).finally(() => { ctx.deforestFlight = null })
}

// Storage ladder (h0lo.69): chests and crafting are a convenience, never a
// precondition. Past the chest rungs the harvest stays in the pack as logs,
// and a full pack stops before cutting a log it cannot hold.
function storageFallback(bot, ctx, job, why) {
  if (!job.noStorage) console.log(`deforest storage rung=logs why=${why}`)
  job.noStorage = true
  job.room = null
  job.chestSpot = null
  job.chestNeeded = false
  clearGoal(bot, ctx)
}

// withChest swallows open/deposit errors as status 'error': retry that chest
// twice (the next tick re-reads it) before moving to the next one.
function chestNext(job, res) {
  if (res?.status !== 'error') { job.chestErrs = 0; return true }
  job.chestErrs = (job.chestErrs || 0) + 1
  if (job.chestErrs < 3) return false
  job.chestErrs = 0
  return true
}

function fits(bot, name) {
  return bot.inventory.emptySlotCount() > 0 || bot.inventory.items().some(i =>
    i.name === name && i.count < (i.stackSize || bot.registry.itemsByName[name]?.stackSize || 1))
}

function surveyTick(bot, ctx, job, now) {
  if (!job.surveyTarget) {
    const pos = bot.entity.position
    job.survey.sort((a, b) => a.point.xzDistanceTo(pos) - b.point.xzDistanceTo(pos))
    job.surveyTarget = job.survey[0]
  }
  const area = job.surveyTarget
  const { point, minX, maxX, minZ, maxZ } = area
  const key = `deforest:survey:${point.x},${point.z}`
  // The target tile and the two-block margin used to recognize leaf crowns
  // may span several world chunks. Wait for those reads before classifying.
  const ready = [minX - 2, point.x, maxX + 2].every(x =>
    [minZ - 2, point.z, maxZ + 2].every(z => bot.blockAt(new Vec3(x, point.y, z)) != null))
  if (ready) {
    // At most eight blocks horizontally and 22 vertically in any direction.
    // A small search per chunk also avoids missing distant diagonal sections
    // in the octahedral findBlocks iterator.
    // Seeds from this tile, branches followed across the whole clearing.
    job.logs = remember(job, targets(bot, job.logTypes, point, 25, area, job.bounds, job, ctx)
      .filter(t => !job.surveyed.has(String(t.pos)) && job.surveyed.add(String(t.pos))))
  } else {
    const approach = new Vec3(point.x, bot.entity.position.y, point.z)
    if (walk(bot, ctx, job, approach, 2, key, now, new goals.GoalNearXZ(point.x, point.z, 2))) return
    job.unseen++
  }
  job.survey.shift()
  job.surveyTarget = null
  if (ctx.lastGoalKey === key) clearGoal(bot, ctx)
}

function selectLog(bot, job, climbing) {
  const pos = bot.entity.position
  const last = job.felled.at(-1)
  const size = fleet.role(bot) === 'member' ? fleet.roster().length : 0
  const slot = size && fleet.memberIndex(bot)
  // Same preference all the way up a column. A nearby unassigned tree
  // still beats a long trip, and the last tree is open to everyone.
  const score = ({ pos: p }) => {
    const continuing = last && p.x === last.x && p.z === last.z
    if (size && climbing && continuing) return -1
    const dist = Math.hypot(p.x - pos.x, p.z - pos.z)
    if (!size || continuing) return dist
    const owner = ((p.x + 3 * p.z) % size + size) % size
    return dist + (owner === slot ? 0 : 8)
  }
  job.logs.sort((a, b) => score(a) - score(b) || a.pos.y - b.pos.y)
  job.target = job.logs[0]
}

// Yield once per target to a higher fleet member already at the trunk.
// Never suspend a live climb or prevent an ordinary in-reach cut.
function peerClimbing(bot, t, feet, now) {
  if (fleet.role(bot) !== 'member' || (t.peerUntil != null && now >= t.peerUntil)) return false
  const p = t.pos
  const above = fleet.roster().some(name => {
    const q = bot.players?.[name]?.entity?.position
    return name !== bot.username && q && q.y >= feet.y + 2 && Math.abs(q.y - p.y) <= 5 &&
      Math.hypot(Math.floor(q.x) - p.x, Math.floor(q.z) - p.z) <= 2
  })
  if (above) t.peerUntil ??= now + WALK_MS
  return above
}

function dropTick(bot, ctx, job, now, climbing) {
  const { name, pos, before, until } = job.pickup
  const { minX, maxX, minZ, maxZ } = job.bounds
  const got = count(bot, name) > before
  if (!got && now < until) {
    if (climbing) return // let the drop land without leaving this tower
    const drop = Object.values(bot.entities || {}).find(e => e.position && Math.hypot(e.position.x - pos.x, e.position.z - pos.z) <= 3 &&
      e.position.x >= minX && e.position.x < maxX + 1 && e.position.z >= minZ && e.position.z < maxZ + 1 &&
      e.position.y <= pos.y + 2 && e.position.y >= pos.y - 40 &&
      e.getDroppedItem?.()?.name?.replace(/^minecraft:/, '') === name)
    if (drop) {
      const p = drop.position.floored()
      walk(bot, ctx, job, p, 0, `deforest:pickup:${p}`, now)
    }
    return
  }
  if (got) {
    job.wood.add(name)
    job.batch++
  } else job.missed++
  job.pickup = null
  // Only an inventory confirmation at rest costs no body action this tick.
  const ready = got && !climbing && !ctx.lastGoalKey && !bot.pathfinder?.goal &&
    bot.entity.onGround !== false && bot.pathfinder?.isMoving?.() === false
  clearGoal(bot, ctx)
  return ready
}

function placeChest(bot, ctx, job, chest, now) {
  const tried = job.triedSpots || (job.triedSpots = new Set())
  const p = job.chestSpot || (job.chestSpot = tried.size < PLACE_ATTEMPTS && findChestSpot(bot, ctx, tried))
  if (!p) { storageFallback(bot, ctx, job, 'chest-spot'); return }
  const reject = () => {
    tried.add(String(p))
    job.chestSpot = null
    clearGoal(bot, ctx)
  }
  if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, p, 2, `deforest:storage:${p}`, now)) reject()
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'chest placement', async (active) => {
    const placed = await placeStorageBlock(bot, ctx, p, chest, () => active() && !job.paused)
    if (!active()) return
    if (!placed) {
      if (!job.paused) reject()
      return
    }
    job.storage.push(p)
    job.chestSpot = null
    job.chestNeeded = false
    job.newChests = (job.newChests || 0) + 1
    tried.clear()
    require('./stockpile').rememberChests(ctx, [p])
  })
}

function convertStorageWood(bot, ctx, job, room) {
  for (const item of bot.inventory.items()) {
    const name = item.name
    if (!WOOD.test(name) || room.triedWood.has(name)) continue
    const recipe = plankRecipe(bot, name)
    if (!recipe) continue
    const plank = plankFor(name)
    const before = count(bot, name)
    const beforePlanks = count(bot, plank)
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'storage wood craft', async (active) => {
      try {
        // These planks fund the storage itself. They may use the bootstrap
        // slot, with safeCraft still checking room for the actual result.
        await require('./craft').safeCraft(bot, recipe, 1, null, {
          ctx, active: () => active() && !job.paused, keepInventory: true,
        })
      } catch (_) { /* inventory may still have changed */ }
      if (!active()) return
      const used = Math.max(0, before - count(bot, name))
      const original = Math.min(used, job.base.get(name) || 0)
      const made = Math.max(0, count(bot, plank) - beforePlanks)
      job.base.set(name, (job.base.get(name) || 0) - original)
      if (original && made) job.base.set(plank, (job.base.get(plank) || 0) + made)
      if (used && made) {
        if (!original) job.wood.add(name)
        room.triedWood.clear()
      } else if (!job.paused) room.triedWood.add(name)
    })
    return true
  }
  return false
}

// An unused off-hand can hold one nonessential stack while the bot makes a
// chest on a genuinely full pack. No cursor hold or dropped stack is needed.
function bufferForStorage(bot, ctx, job, room) {
  if (room.bufferTried) return false
  const axe = carried(bot, { kind: 'axe', tier: 0 })
  const item = storageBufferItem(bot, item => item.name !== axe?.name)
  if (!item) return false
  room.bufferTried = true
  run(bot, ctx, job, 'off-hand storage buffer', async (active) => {
    const before = count(bot, item.name)
    try { await bot.equip(item, 'off-hand') } catch (_) { /* verify the observed slot */ }
    if (!active()) return
    const hand = bot.inventory.slots?.[OFF_HAND_SLOT]
    const moved = hand?.name === item.name ? Math.min(hand.count, before - count(bot, item.name)) : 0
    if (moved > 0) {
      const base = job.base.get(item.name) || 0
      const original = Math.min(base, moved)
      room.buffered = { name: item.name, original }
      if (original) job.base.set(item.name, base - original)
      room.storageCraftBlocked = false
      room.triedWood.clear()
    }
  })
  return true
}

function provision(bot, ctx, job, planks, now) {
  if (job.newChests >= NEW_CHESTS_PER_BATCH) {
    storageFallback(bot, ctx, job, 'new-chests')
    return
  }
  const chest = bot.inventory.items().find(item => item.name === 'chest')
  if (chest) { placeChest(bot, ctx, job, chest, now); return }
  const room = job.room
  if (room?.storageCraftBlocked) {
    if (!bufferForStorage(bot, ctx, job, room)) storageFallback(bot, ctx, job, 'craft-room')
    return
  }
  const craft = require('./craft')
  const tables = require('./tablespot')
  const table = storageStation(bot, ctx, job.storageTable, job.tableUnreachable)
  const carriedTable = count(bot, 'crafting_table') > 0
  // With pressure and no table, stage its four planks first. Consuming
  // that whole stack can fit at zero empty slots and releases it on place.
  const need = table ? 8 : room ? (carriedTable ? 0 : 4) : (carriedTable ? 8 : 12)
  const pack = Object.fromEntries(planks.map(name => [name, count(bot, name) - (room ? 0 : job.base.get(name) || 0)]))
  const total = Object.values(pack).reduce((n, amount) => n + amount, 0)
  if (total < need) {
    if (room && convertStorageWood(bot, ctx, job, room)) return
    if (room?.triedWood.size && bufferForStorage(bot, ctx, job, room)) return
    if (room) storageFallback(bot, ctx, job, 'materials')
    else if ((job.logs.length || job.survey.length) && bot.inventory.emptySlotCount() >= 2) {
      job.batch = 0 // collect more of the ordered clearing before trying again
      clearGoal(bot, ctx)
    } else storageFallback(bot, ctx, job, `planks<${need}`)
    return
  }
  if (table && !craft.tableUsable(bot, table.block, table.pos)) {
    if (!walk(bot, ctx, job, table.pos, 3, `deforest:table:${table.pos}`, now, craft.tableGoal(bot, table.pos))) {
      job.storageTable = null
      job.tableUnreachable = true
      clearGoal(bot, ctx)
    }
    return
  }
  clearGoal(bot, ctx)
  if (!table && carriedTable) {
    job.tableTries = (job.tableTries || 0) + 1
    if (job.tableTries > PLACE_ATTEMPTS) { storageFallback(bot, ctx, job, 'table-spot'); return }
    run(bot, ctx, job, 'crafting table placement', async (active) => {
      const placed = await tables.tableFor(bot, ctx, {
        local: true, active: () => active() && !job.paused, allowDig: false,
      }).catch(() => null) // tablespot remembers rejected placement cells
      if (placed && active()) job.storageTable = placed
    })
    return
  }
  const name = table ? 'chest' : 'crafting_table'
  const tailored = storageRecipe(bot, name, table?.block, pack)
  if (!tailored) {
    storageFallback(bot, ctx, job, `recipe-${name}`)
    return
  }
  const before = count(bot, name)
  if (name === 'chest') job.chestNeeded = true
  run(bot, ctx, job, `${name} craft`, async (active) => {
    try {
      await craft.safeCraft(bot, tailored, 1, table?.block || null, { ctx, item: name, active: () => active() && !job.paused, keepInventory: true })
      if (active() && !job.paused && count(bot, name) <= before) await craft.syncInventory(bot)
    } catch (error) {
      if (!room || error?.message !== 'inventory-full') throw error
      if (active() && !job.paused) room.storageCraftBlocked = true
      return
    } finally {
      for (const [wood, amount] of Object.entries(pack)) {
        const base = job.base.get(wood) || 0
        const spent = Math.max(0, amount - Math.max(0, count(bot, wood) - (room ? 0 : base)))
        job.used += spent
        if (room && spent) job.base.set(wood, Math.max(0, base - spent))
      }
    }
    if (!active()) return
    if (!job.paused && count(bot, name) <= before) throw new Error('craft did not land')
  })
}

function capacityTick(bot, ctx, job, now) {
  // safeCraft clears the player cursor, which can drop it when the pack has
  // no room. A stale cursor must never be cleared to start bulk storage.
  if (bot.inventory.selectedItem) {
    if (job.cursorTried) { storageFallback(bot, ctx, job, 'cursor'); return }
    job.cursorTried = true
    run(bot, ctx, job, 'cursor', async () => { await restoreStorageCursor(bot, bot.inventory) })
    return
  }
  job.cursorTried = false
  const room = job.room || (job.room = { chestIndex: 0, triedWood: new Set() })
  const at = job.storage[room.chestIndex]
  if (!at) {
    const planks = [...new Set(bot.inventory.items().map(item => item.name).filter(name => name.endsWith('_planks')))]
    provision(bot, ctx, job, planks, now)
    return
  }
  if (bot.entity.position.distanceTo(at.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, at, 2, `deforest:chest:${at}`, now)) room.chestIndex++
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'inventory deposit', async (active) => {
    const valid = () => active() && !job.paused
    const axe = carried(bot, { kind: 'axe', tier: 0 })
    const harvestPlanks = new Set([...job.wood].map(plankFor))
    const isHarvest = name => job.wood.has(name) || harvestPlanks.has(name)
    const stacks = [...bot.inventory.items()].sort((a, b) => Number(isHarvest(a.name)) - Number(isHarvest(b.name)))
    const transfers = new Map()
    let cursorUnresolved = false
    let free = bot.inventory.emptySlotCount()
    const res = await withChest(bot, ctx, async window => {
      try {
        for (const item of stacks) {
          if (!valid()) return
          if (free >= 2 && isHarvest(item.name)) break
          if (free >= ROOM_TARGET && transfers.size) break
          const entry = bot.registry.itemsByName[item.name]
          if (!entry) continue
          const transfer = transfers.get(item.name) || { before: count(bot, item.name), amount: 0 }
          const remaining = transfer.before - transfer.amount - Number(axe?.name === item.name)
          const capacity = chestCapacity(window, { ...item, type: entry.id }, entry.stackSize)
          const amount = Math.min(item.count, remaining, capacity)
          if (amount <= 0) continue
          transfers.set(item.name, transfer)
          transfer.amount += amount
          await window.deposit(entry.id, item.metadata ?? null, amount, item.nbt)
          if (amount === item.count) free++
        }
      } finally {
        try { await restoreStorageCursor(bot, window) } catch (_) { /* recount after close */ }
        cursorUnresolved = !!window.selectedItem
      }
    }, at, valid)
    if (transfers.size) {
      try { await require('./craft').syncInventory(bot) } catch (_) { /* use the observed pack */ }
    }
    if (cursorUnresolved) {
      if (valid()) room.chestIndex++
      return
    }
    for (const [name, { before, amount }] of transfers) {
      const moved = Math.max(0, Math.min(amount, before - count(bot, name)))
      const base = job.base.get(name) || 0
      const original = Math.min(base, moved)
      if (original) job.base.set(name, base - original)
      if (harvestPlanks.has(name)) job.stored += moved - original
      else if (job.wood.has(name)) job.storedLogs = (job.storedLogs || 0) + moved - original
    }
    if (!valid()) return
    const slots = bot.inventory.emptySlotCount()
    if (slots >= 2) {
      const buffered = room.buffered
      if (buffered && bot.inventory.slots?.[OFF_HAND_SLOT]?.name === buffered.name) {
        const before = count(bot, buffered.name)
        room.buffered = null
        try { await bot.unequip('off-hand') } catch (_) { /* preserve it in the off-hand on failure */ }
        const returned = Math.min(buffered.original, Math.max(0, count(bot, buffered.name) - before))
        if (returned) job.base.set(buffered.name, (job.base.get(buffered.name) || 0) + returned)
        return
      }
      job.room = null
      job.chestIndex = 0
      job.newChests = 0
      job.chestNeeded = false
      console.log(`deforest storage resumed freeSlots=${slots}`)
    } else if (chestNext(job, res)) room.chestIndex++
  })
}

function bankTick(bot, ctx, job, now) {
  if (job.noStorage) { // logs rung: keep the harvest raw in the pack
    job.batch = 0
    if (!job.logs.length && !job.survey.length) endPass(bot, ctx, job, now)
    return
  }
  for (const name of job.wood) {
    const logs = count(bot, name) - (job.base.get(name) || 0)
    if (logs <= 0) continue
    const recipe = plankRecipe(bot, name)
    if (!recipe) continue // that wood stays as logs
    if (bot.inventory.emptySlotCount() < 1) { capacityTick(bot, ctx, job, now); return }
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'craft', async (active) => {
      const before = count(bot, name)
      await bot.craft(recipe, 1, null)
      if (active() && count(bot, name) >= before) throw new Error('log was not consumed')
    })
    return
  }
  // Mid-job banks keep a few harvested planks: the pillar rung climbs on them.
  const keep = !job.final && (job.logs.length || job.survey.length || job.deferred.length) ? PILLAR_PLANKS : 0
  const planks = [...new Set([...job.wood].map(plankFor))]
    .filter(name => count(bot, name) > (job.base.get(name) || 0) + keep)
  if (!planks.length && job.chestNeeded && count(bot, 'chest') > 0) {
    provision(bot, ctx, job, planks, now) // the final chest recipe may have spent the whole batch
    return
  }
  if (!planks.length) {
    job.batch = 0
    job.newChests = 0
    if (!keep) job.wood.clear()
    job.chestIndex = 0
    if (!job.logs.length && !job.survey.length) endPass(bot, ctx, job, now)
    return
  }

  const at = job.storage[job.chestIndex]
  if (!at) { provision(bot, ctx, job, planks, now); return }
  if (bot.entity.position.distanceTo(at.offset(0.5, 0.5, 0.5)) > INTERACT_REACH) {
    if (!walk(bot, ctx, job, at, 2, `deforest:chest:${at}`, now)) job.chestIndex++
    return
  }
  clearGoal(bot, ctx)
  run(bot, ctx, job, 'deposit', async (active) => {
    const attempts = []
    const res = await withChest(bot, ctx, async window => {
      for (const name of planks) {
        if (!active()) return
        const item = bot.registry.itemsByName[name]
        const before = count(bot, name)
        const capacity = window.slots.slice(0, window.inventoryStart).reduce((n, stack) => {
          if (!stack) return n + item.stackSize
          return n + (stack.type === item.id ? item.stackSize - stack.count : 0)
        }, 0)
        const amount = Math.min(before - (job.base.get(name) || 0) - keep, capacity)
        if (amount <= 0) continue
        attempts.push({ name, before, amount })
        await window.deposit(item.id, null, amount)
      }
    }, at, active)
    // Mineflayer copies the container's player slots back on close.
    for (const { name, before, amount } of attempts) {
      job.stored += Math.max(0, Math.min(amount, before - count(bot, name)))
    }
    if (active() && chestNext(job, res)) job.chestIndex++
  })
}

// A sealed one/two-cell pit has no walking route to any trunk. Reuse
// the attributed pillar rung for exactly one step, then walk off without
// edits and remove the receipt-backed step from the rim.
function pitExit(bot, ctx, job, feet, now) {
  if (job.escape) {
    const { start, rim, until } = job.escape
    // Crossing into the rim column can precede landing by several ticks.
    if (now < until && !bot.entity.onGround && ctx.lastGoalKey === 'deforest:rim:' + key(rim)) return true
    if (now < until && feet.x === start.x && feet.z === start.z) {
      if (job.pillarGoal && bot.pathfinder.goal === job.pillarGoal && reach.live(ctx) &&
          (!bot.entity.onGround || feet.equals(start))) return true
      const landed = job.supports.has(key(start)) && feet.equals(start.offset(0, 1, 0))
      if (landed && job.reachAt) job.reachResult = 'ok'
      scaffold(bot, ctx, job, false)
      if (landed && standable(bot, rim) && !occupied(bot, rim)) {
        return walk(bot, ctx, job, rim, 0, 'deforest:rim:' + key(rim), now, new goals.GoalBlock(rim.x, rim.y, rim.z))
      }
    }
    job.escape = null
    scaffold(bot, ctx, job, false)
    if (ctx.lastGoalKey?.startsWith('deforest:rim:')) clearGoal(bot, ctx)
    return feet.equals(rim) && bot.entity.onGround && tidySupports(bot, ctx, job)
  }
  if (process.env.BOT_BODY !== 'baritone' || !job.target || !job.unwatch || job.pillarGoal ||
      bot.supportsNativePlacement !== true || job.supports.size || !bot.entity.onGround ||
      ctx.lastPathStatus !== 'noPath' || !/^deforest:(log|base|stance):/.test(ctx.lastGoalKey) ||
      job.walk?.key !== ctx.lastGoalKey || now - job.walk.at < PIT_GRACE_MS || job.pitTried?.equals(feet)) return false
  const { minX, maxX, minZ, maxZ } = job.bounds
  const inside = p => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ
  if (job.tidy && (feet.y < job.bounds.minY || feet.y >= job.bounds.maxY)) return false
  if (!inside(feet) || !solidBelow(bot, feet) || litter.planned(ctx, feet, 'dirt') ||
      castle.anyCastle(ctx, c => castle.yardRing(c, feet)) ||
      !bot.inventory.items().some(i => /^(dirt|cobblestone)$|_planks$/.test(i.name))) return false
  for (let dy = 0; dy <= 3; dy++) {
    const p = feet.offset(0, dy, 0)
    if (bot.blockAt(p)?.name !== 'air' || occupied(bot, p)) return false
  }
  const pit = [feet]
  let rim
  for (const cell of pit) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const wall = cell.offset(dx, 1, dz)
      const side = wall.offset(0, -1, 0)
      if (pit.some(p => p.equals(side))) continue
      if (bot.blockAt(wall)?.boundingBox !== 'block') {
        // A fence above a one-high step also closes the route.
        if (bot.blockAt(side)?.boundingBox === 'block' && bot.blockAt(wall.offset(0, 1, 0))?.boundingBox === 'block') continue
        if (pit.length === 2 || !standable(bot, side)) return false
        pit.push(side)
        continue
      }
      const top = wall.offset(0, 1, 0)
      if (cell === feet && inside(top) && /^(grass_block|dirt|cobblestone|stone)$/.test(bot.blockAt(wall).name) &&
          bot.blockAt(top)?.name === 'air' && bot.blockAt(top.offset(0, 1, 0))?.name === 'air' && !occupied(bot, top)) rim = top
    }
  }
  if (!rim) return false
  job.pitTried = feet
  job.escape = { start: feet, rim, until: now + WALK_MS }
  console.log('deforest pit step ' + key(feet) + ' rim=' + key(rim))
  const step = feet.offset(0, 1, 0)
  scaffold(bot, ctx, job, true, step)
  return walk(bot, ctx, job, step, 0, 'deforest:pillar:pit:' + key(feet), now, new goals.GoalBlock(step.x, step.y, step.z))
}

function tick(bot, ctx, now) {
  const job = ctx.deforest
  if (!job || ctx.deforestFlight || ctx.digInFlight || ctx.craftInFlight || ctx.gearInFlight ||
      ctx.equipInFlight || ctx.stockpileInFlight || ctx.reclaimInFlight || bot.currentWindow) return
  if (job.tree?.world && job.tree.world !== worldDimensionKey(bot)) return cancel(bot, ctx)
  if (job.tidy && job.bounds.dimension !== bot.game.dimension) {
    cancel(bot, ctx)
    say(bot, 'tidy stopped — dimension changed')
    return
  }
  job.paused = false
  watchSupports(bot, ctx, job)
  if (job.finishing) { finish(bot, ctx, job, now); return }
  const last = job.felled.at(-1)
  const { x, y, z } = bot.entity.position
  const feet = new Vec3(x, y, z).floored()
  const floor = feet.offset(0, -1, 0)
  const onTower = job.supports?.has(key(floor))
  // A peer may have stripped the lower tower. Keep our last foothold
  // and release the body instead of walking to every unreachable base.
  if (onTower && bot.entity.onGround && !job.pillarGoal && job.tidy?.targets.some(t => t.kind === 'column') &&
      !solidBelow(bot, floor)) {
    console.log(`deforest supports stranded feet=${feet} left=${job.logs.length}`)
    cancel(bot, ctx)
    return job.tidy.afterCuts(job, job.supports.size)
  }
  if (pitExit(bot, ctx, job, feet, now)) return
  // High debris is ordered top down. Reuse this stance across the cluster,
  // then remove one confirmed support per landing as the cut descends.
  const next = job.logs[0]
  const climbing = onTower && (next?.kind === 'column'
    ? next.pos.y >= feet.y && next.pos.y <= feet.y + 4 &&
      (Math.hypot(next.pos.x - feet.x, next.pos.z - feet.z) <= 3 || bot.canDigBlock(bot.blockAt(next.pos)))
    : last && job.logs.some(t => t.pos.x === last.x && t.pos.z === last.z && t.pos.y === last.y + 1) &&
      bot.inventory.emptySlotCount() >= 2)
  // Never compete with a live walk for its next step. Cleanup owns the
  // body between climbs, and once more before the final report.
  // Trim the completed column before leaving ground reach or descending.
  // Never walk for leaves. Only spend a short window here, even on a dense crown.
  const crown = job.crown
  if (crown && !climbing && !job.target && !ctx.lastGoalKey && bot.entity.onGround !== false &&
      bot.inventory.emptySlotCount() > 0 && now < crown.until && crown.tries < 6) {
    while (crown.cells.length) {
      const p = crown.cells.shift()
      const leaf = bot.blockAt(p)
      if (!leafSafe(bot, ctx, job, leaf)) continue
      crown.tries++
      run(bot, ctx, job, 'dig', async active => {
        try { await bot.dig(leaf) } catch (_) { /* retry at the final sweep */ }
        if (active() && bot.blockAt(p)?.name === 'air') job.leaves++
      })
      return
    }
  }
  job.crown = null
  if (!job.target && !climbing && !ctx.lastGoalKey?.startsWith('deforest:') && tidySupports(bot, ctx, job)) return
  // An order accepted while the old job's action was in flight: count the
  // starting stock only once that action has landed.
  if (!job.ticked) { job.ticked = true; job.base = snapshot(bot) }
  // Local tidy borrows the approach and scaffold ladder only. Never
  // survey more trees, bank wood, or trim adjacent living foliage.
  if (job.tidy) {
    if (!job.logs.length) return finish(bot, ctx, job, now)
    job.target ??= job.logs[0]
  }
  if (job.pickup && !dropTick(bot, ctx, job, now, climbing)) return
  if (job.room) { capacityTick(bot, ctx, job, now); return }
  if ((!climbing && job.batch >= BATCH_LOGS) || (!job.logs.length && !job.survey.length) || (job.batch && bot.inventory.emptySlotCount() < 2)) {
    bankTick(bot, ctx, job, now)
    return
  }
  if (!job.tidy && !job.noStorage && bot.inventory.emptySlotCount() < 2) { capacityTick(bot, ctx, job, now); return }
  if (!job.logs.length) { surveyTick(bot, ctx, job, now); return }
  if (!job.tree && now - (job.progressAt ??= now) >= PROGRESS_MS) {
    job.progressAt = now
    reportSupports(job)
    if (job.tidy) say(bot, `tidy: removed ${job.cut}, checking ${job.logs.length} more`)
    else say(bot, `deforest: ${job.cut}/${job.cut + job.logs.length + job.deferred.length} logs`)
  }
  // Check between trees/cuts, never interrupt a climb or a live log walk.
  if (!job.target && last && !climbing && !job.supports.has(key(feet.offset(0, -1, 0))) &&
      (job.sweepId != null || bot.entity.onGround !== false) && bot.inventory.emptySlotCount() >= 2 &&
      job.cut + job.logs.length >= BATCH_LOGS && now >= (job.nextSweep || 0) &&
      sweepDrops(bot, ctx, job, now, true)) return
  if (!job.target) selectLog(bot, job, climbing)
  const t = job.target
  const { pos, name } = t
  const advance = () => {
    job.logs.shift()
    // A refused summit is still there. Do not retry the same climb for
    // every cell below it or leave an unsupported cap.
    if (t.kind === 'column' && t.foot && bot.blockAt(pos)?.name === name) {
      job.logs = job.logs.filter(q => q.kind !== 'column' || !t.foot.equals(q.foot))
    }
    job.target = null
    if (t.noColumnPath) job.walk = null
    scaffold(bot, ctx, job, false)
    clearGoal(bot, ctx)
  }
  const block = bot.blockAt(pos)
  if (block && block.name !== name) { advance(); return }
  if (!job.tidy && block && (isOwnPlaced(ctx, block) || !member(bot, job, block))) { advance(); return }
  const deny = block && logDeny(bot, ctx, job, block)
  if (job.tidy && (deny || !block)) { advance(); return }
  if (job.noStorage && (bot.inventory.selectedItem || !fits(bot, name))) {
    job.full = true
    finish(bot, ctx, job, now)
    return
  }
  if (job.tree && !deny && block && process.env.BOT_BODY === 'baritone' && !job.pillarGoal && !job.supports.size &&
      !t.underDone && (t.under || t.refused || job.tree.floating && (!bot.canDigBlock(block) || bot.entity.onGround === false)) &&
      approachUnderTree(bot, ctx, job, t, feet, now)) return
  // Once dry landings run out, the pillar approach would dive back under
  // the log. finishTree rechecks the intact log and schedules a retry.
  if (job.tree?.floating && t.failedLanding && t.underDone && bot.entity.isInWater &&
      !job.pillarGoal && !job.supports.size) {
    logLine(t, t.rung || 'a', 'wet-landing-failed')
    advance()
    return
  }
  // Native reach can turn true mid-jump, several blocks short of
  // the planned stance. Finish the ascent before cancelling that path.
  const ascending = t.kind === 'column' && job.pillarGoal && feet.y < pos.y - 3
  if (t.kind === 'column' && job.pillarGoal && feet.y >= job.pillarGoal.y && !bot.entity.onGround && now - job.walk.at < PIT_GRACE_MS) return
  if (block && !deny && !ascending && !t.hold && bot.canDigBlock(block)) {
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'dig', async (active) => {
      const req = requirement(block)
      const axe = req && carried(bot, req)
      if (axe && bot.heldItem?.name !== axe.name && !job.axeFailed) {
        try { await bot.equip(axe, 'hand') } catch (_) { job.axeFailed = true }
      }
      if (!active() || job.paused) return
      const current = bot.blockAt(pos)
      if (current?.name !== name || logDeny(bot, ctx, job, current) || !bot.canDigBlock(current)) return
      const before = count(bot, name)
      let refusal
      try { await bot.dig(current, undefined, undefined, () => active() && !job.paused) } catch (e) { refusal = e?.code || e?.message }
      if (!active()) return
      const after = bot.blockAt(pos)
      if (after && after.name !== name) {
        job.cut++
        job.passCut++
        if (!job.tidy || t.kind === 'tree') job.felled.push(pos)
        else if (t.kind !== 'dry') job.debris.push({ name, pos })
        logLine(t, t.rung || 'a', 'cut')
        if (job.reachAt) job.reachResult = 'ok'
        if (job.tidy) { advance(); return }
        job.pickup = { name, pos, before, until: Date.now() + PICKUP_MS }
        advance()
        if (!job.logs.some(t => t.pos.x === pos.x && t.pos.z === pos.z && t.pos.y > pos.y)) {
          const cells = leafList(bot, job, [pos]).sort((a, b) => a.distanceTo(pos) - b.distanceTo(pos))
          job.crown = { cells, tries: 0, until: now + SWEEP_MS }
        }
      } else if (!job.paused) {
        if (job.tree) t.refused = true
        nextRung(job, t, job.tree ? `dig-refused feet=${feet} ground=${bot.entity.onGround} reason=${refusal || 'unchanged'}` : 'dig-refused')
        t.hold = true // one ladder action before the next dig attempt
      }
    })
    return
  }
  t.hold = false
  if (t.rung === 'd' && !job.pillarGoal && !deny && block && peerClimbing(bot, t, feet, now)) {
    if (ctx.lastGoalKey?.startsWith('deforest:')) clearGoal(bot, ctx)
    return
  }
  ladder(bot, ctx, job, t, block, deny, now, advance)
}

function member(bot, job, block) {
  return job.members.has(key(block.position)) || isTreeLog(bot, block)
}

// denyReason's woody rule reads isTreeLog; a flood-filled branch log is a
// tree member, so only real structure protection (castle, farm, house) stays.
function logDeny(bot, ctx, job, block) {
  if (job.tidy) return job.tidy.safe(bot, ctx, job.target, job.bounds) ? null : 'protected'
  if (!block || isOwnPlaced(ctx, block) || !member(bot, job, block) ||
      (job.target?.detached && !detachedTip(bot, block))) return 'protected'
  const deny = denyReason(bot, block, ctx)
  if (deny !== 'protected' || isTreeLog(bot, block)) return deny
  let props = null
  try { props = block.getProperties?.() } catch (_) { props = null }
  return structureOwner(ctx, block.position, block.name, props) || inHouseFootprint(ctx.home, block.position) ? deny : null
}

const RUNGS = ['a', 'b', 'c', 'd', 'e']
function nextRung(job, t, why) {
  const at = RUNGS.indexOf(t.rung || 'a')
  logLine(t, t.rung || 'a', why)
  t.rung = RUNGS[Math.min(at + 1, RUNGS.length - 1)]
  t.stance = 0
}

function standable(bot, p) {
  const feet = bot.blockAt(p), head = bot.blockAt(p.offset(0, 1, 0)), floor = bot.blockAt(p.offset(0, -1, 0))
  return feet?.boundingBox === 'empty' && head?.boundingBox === 'empty' && floor?.boundingBox === 'block'
}

// A reachable log may be over open water. The regular adjacent stances
// are at crown height, so retry from a supported cell below the canopy.
// Prefer the side of the stump so the sapling cell stays free.
function approachUnderTree(bot, ctx, job, t, feet, now) {
  const pos = t.pos
  if (!t.under) {
    const options = []
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let dy = 2; dy <= 5; dy++) {
        const p = pos.offset(dx, -dy, dz)
        if (t.failedLanding?.equals(p) || feet.equals(p) || !standable(bot, p) || !solidBelow(bot, p) || occupied(bot, p)) continue
        if (bot.entity.isInWater && [p, p.offset(0, 1, 0)].some(q => bot.blockAt(q)?.name !== 'air')) continue
        const floor = bot.blockAt(p.offset(0, -1, 0))
        if (floor.name.endsWith('_leaves') || WOOD.test(floor.name) || HAZARDS.has(floor.name)) continue
        options.push(p)
      }
    }
    const score = p => p.distanceTo(feet) + (job.tree.stump && p.equals(job.tree.stump) ? 2 : 0)
    t.under = options.sort((a, b) => score(a) - score(b))[0]
    t.underUntil ??= now + WALK_MS
  }
  const s = t.under
  if (s && !feet.equals(s) && now < t.underUntil) {
    // At a narrow landing, a hanging leaf can block the only step up.
    // Trim only reachable natural leaves directly over the approach.
    for (let i = 0; i <= 2; i++) for (const dy of [1, 2, 3]) {
      const q = s.offset(Math.sign(feet.x - s.x) * i, dy, Math.sign(feet.z - s.z) * i)
      const leaf = bot.blockAt(q)
      if (leaf?.name !== t.name.replace(/_log$/, '_leaves') || !leafSafe(bot, ctx, job, leaf) || t.leafTried?.has(key(q))) continue
      clearGoal(bot, ctx)
      ;(t.leafTried ||= new Set()).add(key(q))
      run(bot, ctx, job, 'dig', async () => { try { await bot.dig(leaf) } catch (_) { /* try walking */ } })
      return true
    }
    if (walk(bot, ctx, job, s, 0, `deforest:stance:${s}`, now,
      new goals.GoalNear(s.x, s.y, s.z, 0), STANCE_MS)) return true
    // A swimmer can face an impassable lip on one side of the trunk.
    // Retry once from the other available footing within the original deadline.
    if (bot.entity.isInWater && !t.failedLanding) {
      t.failedLanding = s
      t.under = null
      return approachUnderTree(bot, ctx, job, t, feet, now)
    }
  }
  t.underDone = true
  if (s && feet.equals(s)) t.hold = false
  return false
}

function clearColumn(bot, ctx, job, feet, top) {
  for (let y = feet.y; y <= top + 1; y++) {
    const at = new Vec3(feet.x, y, feet.z)
    if (job.tidy && y < top && (y < job.bounds.minY || y > job.bounds.maxY ||
        litter.planned(ctx, at, 'dirt') || castle.anyCastle(ctx, c => castle.yardRing(c, at)))) return false
    if (bot.blockAt(at)?.name !== 'air' || occupied(bot, at)) return false
  }
  return true
}

// A floating stump can sit on an unreachable shelf. On the single retry
// climb from local grade and stop one lower to fit under the crown.
function shelfRetry(job, feet) {
  return job.tree && job.target?.failedBase && job.tree.stump?.y > feet.y + 2
}

function climbBase(bot, ctx, job, pos, feet) {
  const { minX, maxX, minY, minZ, maxZ } = job.bounds
  // Tree jobs use wide vertical bounds (12 below the stump). Look for
  // level ground beside the trunk, not an underground stance at minY.
  const retry = shelfRetry(job, feet)
  const ground = retry ? feet.y : job.tree?.stump?.y ?? feet.y
  const heights = job.tree ? [ground, ground - 1, ground + 1, ground - 2, ground + 2] : [minY, minY + 1, minY + 2]
  const column = job.target?.kind === 'column'
  const radius = column ? 3 : 2
  const options = []
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    if (Math.hypot(dx, dz) > radius) continue
    for (const y of heights) {
      const p = new Vec3(pos.x + dx, y, pos.z + dz)
      if (p.x < minX || p.x > maxX || p.z < minZ || p.z > maxZ || y > pos.y) continue
      if (job.target?.failedBase?.equals(p)) continue
      if (standable(bot, p) && solidBelow(bot, p) && !bot.blockAt(p.offset(0, -1, 0))?.name?.endsWith('_leaves') &&
          clearColumn(bot, ctx, job, p, Math.max(y, pos.y - (retry ? 4 : 3)))) options.push(p)
    }
  }
  if (column) {
    // Prefer a common climb for nearby shafts and their connecting arms.
    const score = p => {
      let cells = 0, far = 0
      for (const t of job.logs) {
        const d = Math.hypot(t.pos.x - p.x, t.pos.z - p.z)
        if (t.kind !== 'column' || d > radius) break
        cells++
        far = Math.max(far, d)
      }
      return cells * 4 - far
    }
    return options.map(p => ({ p, score: score(p) }))
      .sort((a, b) => b.score - a.score || a.p.distanceTo(feet) - b.p.distanceTo(feet))[0]?.p
  }
  return options.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))[0]
}

// Reach ladder (h0lo.68): every rung is bounded and falls through to the
// next; the last one defers the log to the next pass, never a drop.
function ladder(bot, ctx, job, t, block, deny, now, advance) {
  const { pos } = t
  const rung = t.rung || 'a'
  const native = process.env.BOT_BODY === 'baritone'
  const feet = bot.entity.position.floored()
  const high = native && pos.y - feet.y > 3
  const nearby = Math.hypot(pos.x - feet.x, pos.z - feet.z) <= (t.kind === 'column' ? 3 : 2)
  // A horizontal goal can lead straight into a pit under a detached crown.
  // Choose the actual climb site before walking and hold it across the approach.
  const chooseBase = job.tree ? !deny && (high || t.base) :
    job.tidy && (high || t.base || !nearby) && pos.y >= job.bounds.minY + 2
  const approach = chooseBase && native && !job.pillarGoal && !job.supports.size && rung === 'a'
  if (approach) t.base ??= climbBase(bot, ctx, job, pos, feet)
  // When the canopy seals every column, tree work can still use the
  // ordinary ladder to trim reachable wild leaves. Tidy keeps foliage.
  if (approach && (t.base || job.tidy || t.failedBase)) {
    const s = t.base
    if (!s || !feet.equals(s)) {
      const far = s && t.kind === 'column' && feet.distanceTo(s) > 8
      if (s && walk(bot, ctx, job, s, 0, `deforest:stance:${s}${far ? ':approach' : ''}`, now,
        new goals.GoalNear(s.x, s.y, s.z, far ? 4 : 0), far ? WALK_MS : STANCE_MS)) return
      if (s && !t.failedBase) {
        logLine(t, 'a', `alternate-base feet=${feet} base=${s} path=${ctx.lastPathStatus}`)
        t.failedBase = s
        t.base = null
        clearGoal(bot, ctx)
        return
      }
      if (s) t.noColumnPath = true
      logLine(t, 'a', s ? 'no-column-path' : 'column-blocked')
      advance()
      return
    }
    if (high) t.rung = 'd'
    else nextRung(job, t, 'no-reach')
    return
  }
  // A no-place path to the top of a tree can fail without approaching it.
  // Walk underneath first, including on return from a mid-climb bank.
  if (high && !deny && !job.pillarGoal && (rung === 'a' || rung === 'd') && !nearby) {
    t.approachUntil ??= now + WALK_MS
    if (now < t.approachUntil && walk(bot, ctx, job, pos, 2, `deforest:base:${pos}`, now,
      new goals.GoalNearXZ(pos.x, pos.z, 2))) return
    nextRung(job, t, 'no-base')
    return
  }
  if (rung === 'a') {
    if (high && nearby) { nextRung(job, t, 'above-reach'); return }
    // A refusal at this stance (below-feet trap, submerged) needs another stance, not a longer walk.
    if (deny || !walk(bot, ctx, job, pos, 2, `deforest:log:${pos}`, now)) nextRung(job, t, deny || 'no-reach')
    return
  }
  if (rung === 'b') {
    t.stances ||= [0, 1, -1].flatMap(dy => [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => pos.offset(dx, dy, dz)))
    // A no-edit walk cannot jump from the ground onto a floating crown.
    if (job.tidy && high) t.stances = t.stances.filter(p => !bot.blockAt(p.offset(0, -1, 0))?.name.endsWith('_leaves'))
    while (t.stance < t.stances.length && !standable(bot, t.stances[t.stance])) t.stance++
    const s = t.stances[t.stance]
    if (!s) { nextRung(job, t, 'no-stance'); return }
    const here = bot.entity.position.floored()
    if (here.equals(s) || !walk(bot, ctx, job, s, 0, `deforest:stance:${s}`, now, new goals.GoalNear(s.x, s.y, s.z, 0), STANCE_MS)) t.stance++
    return
  }
  if (rung === 'c') {
    if (job.tidy) return nextRung(job, t, 'keep-leaves')
    const leaf = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .map(([dx, dy, dz]) => bot.blockAt(pos.offset(dx, dy, dz)))
      .find(b => leafSafe(bot, ctx, job, b) && !t.leafTried?.has(key(b.position)))
    if (!leaf) {
      if (t.leafDug && !t.retried) { t.retried = true; t.rung = 'a'; logLine(t, 'c', 'leaves-cleared') } else nextRung(job, t, 'no-leaves')
      return
    }
    clearGoal(bot, ctx)
    run(bot, ctx, job, 'dig', async (active) => {
      ;(t.leafTried ||= new Set()).add(key(leaf.position))
      try { await bot.dig(leaf) } catch (_) { /* next leaf or rung */ }
      if (active() && bot.blockAt(leaf.position)?.name !== leaf.name) t.leafDug = true
    })
    return
  }
  if (rung === 'd') {
    // Keep the canopy clearance from the chosen base as the climber rises.
    const shelf = shelfRetry(job, t.base || feet)
    const top = pos.y - (shelf ? 4 : 3)
    const staged = t.kind === 'column' || job.tree
    if (native && job.pillarGoal) {
      const g = job.pillarGoal
      const why = deny || (!block ? 'unloaded' : !reach.live(ctx) ? 'expired' :
        feet.x !== g.x || feet.z !== g.z ? 'sidestep' : bot.pathfinder.goal !== g ? 'goal-reset' : null)
      if (why) {
        logLine(t, 'd', `interrupt=${why} feet=${feet} goal=${g.x},${g.y},${g.z} path=${ctx.lastPathStatus} supports=${job.supports.size}`)
        scaffold(bot, ctx, job, false)
        if (t.kind === 'column' && !job.supports.size && !t.retriedClimb) {
          t.retriedClimb = true
          t.rung = 'a'
        } else nextRung(job, t, 'pillar-interrupted')
        return
      }
      if (staged && feet.y === g.y && g.y < top && bot.entity.onGround) {
        logLine(t, 'd', `climbing feet=${feet} supports=${job.supports.size}`)
        job.endPillar()
      }
    }
    if (native && !job.pillarGoal) {
      // Only ascend the current column. Never grant a distant bridge or a
      // second tower while supports from the previous climb remain.
      if (!block || deny || !job.unwatch || bot.supportsNativePlacement !== true ||
          !bot.entity.onGround || !solidBelow(bot, feet) || top <= feet.y ||
          feet.x < job.bounds.minX || feet.x > job.bounds.maxX || feet.z < job.bounds.minZ || feet.z > job.bounds.maxZ ||
          !nearby ||
          [...job.supports.values()].some(e => e.pos.x !== feet.x || e.pos.z !== feet.z)) {
        nextRung(job, t, 'no-safe-column')
        return
      }
      if (!clearColumn(bot, ctx, job, feet, top)) {
        nextRung(job, t, 'column-blocked')
        return
      }
      // Long vertical searches send Baritone sideways onto nearby roofs
      // and trees. Establish the shaft first, then extend it in short legs.
      const rise = job.supports.size >= 10 ? 8 : 2
      const y = staged ? Math.min(top, feet.y + rise) : top
      t.pillar = new goals.GoalBlock(feet.x, y, feet.z)
    }
    const planks = bot.inventory.items().some(i => i.name.endsWith('_planks') && i.count >= 2)
    const log = !job.tidy && !planks && !t.crafted && bot.inventory.items().find(i => WOOD.test(i.name) && plankRecipe(bot, i.name))
    if (log && !job.pillarGoal) {
      t.crafted = true
      clearGoal(bot, ctx)
      run(bot, ctx, job, 'craft', async () => { await bot.craft(plankRecipe(bot, log.name), 1, null) })
      return
    }
    if (!job.scaffold.length) scaffold(bot, ctx, job, true, pos)
    if (!walk(bot, ctx, job, pos, 2, `deforest:pillar:${pos}`, now, t.pillar)) { scaffold(bot, ctx, job, false); nextRung(job, t, 'no-pillar') }
    return
  }
  logLine(t, 'e', 'deferred')
  job.deferred.push({ pos, name: t.name, detached: t.detached })
  advance()
}

function leafList(bot, job, cuts = job.felled) {
  const { minX, maxX, minZ, maxZ } = job.bounds
  const seen = new Set()
  const out = []
  for (const p of cuts) {
    for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
      const q = p.offset(dx, dy, dz)
      if (q.x < minX || q.x > maxX || q.z < minZ || q.z > maxZ || seen.has(key(q))) continue
      seen.add(key(q))
      const b = bot.blockAt(q)
      if (b?.name?.endsWith('_leaves') && wild(b)) out.push(q)
    }
  }
  return out
}

// Leaves of the felled trees, then the dropped saplings/apples/sticks/logs.
// shortcut: no decay wait, leaves are dug at once (same drops, bounded by
// SWEEP_MS each); add a decay wait if the dig time shows up in prod.
function sweepTick(bot, ctx, job, now) {
  if (!job.leafQueue) {
    job.leafQueue = leafList(bot, job)
    job.leavesLeft = 0
  }
  while (job.leafQueue.length) {
    const p = job.leafQueue[0]
    const b = bot.blockAt(p)
    if (leafSafe(bot, ctx, job, b)) {
      clearGoal(bot, ctx)
      run(bot, ctx, job, 'dig', async (active) => {
        try { await bot.dig(b) } catch (_) { /* counted below */ }
        if (!active()) return
        const after = bot.blockAt(p)
        if (after?.name === b.name) job.leavesLeft++
        else if (after) job.leaves++
        job.leafQueue.shift()
      })
      return true
    }
    // Let unreachable leaves decay. Walking back up to sweep the crown
    // rebuilds the tower we just removed.
    if (b?.name?.endsWith('_leaves') && wild(b)) job.leavesLeft++
    job.leafQueue.shift()
  }
  return sweepDrops(bot, ctx, job, now)
}

function sweepDrops(bot, ctx, job, now, nearby = false, final = false) {
  const { minX, maxX, minZ, maxZ } = job.bounds
  const tried = nearby ? (job.nearTried ??= new Set()) : (job.itemTried ??= new Set())
  const tidyHarvest = final && job.tidy?.targets.some(t => t.kind === 'column' || t.kind === 'tree')
  let canopy = 0
  const drops = Object.values(bot.entities || {}).filter(e => {
    const p = e.position
    if (!p || e.id == null || p.x < minX || p.x >= maxX + 1 || p.z < minZ || p.z >= maxZ + 1) return false
    if (job.tidy && (p.y < job.bounds.minY - 4 || p.y > job.bounds.maxY + 1)) return false
    if (nearby && bot.entity.position.distanceTo(p) > 6) return false
    const name = e.getDroppedItem?.()?.name?.replace(/^minecraft:/, '') || ''
    const near = (q, r) => p.y <= q.y + 2 && p.y >= q.y - 40 && p.xzDistanceTo(q) <= r
    const harvest = job.debris.some(d => d.name === name && near(d.pos, 3)) ||
      /(_sapling|^apple|^stick|_log|^mangrove_propagule|_leaves)$/.test(name) && job.felled.some(q => near(q, 5))
    // After descending from a tree or pillar, let canopy drops fall together
    // instead of starting one uphill path per stack. Recheck every tick.
    if (harvest && (tidyHarvest || (job.tree && bot.entity.onGround !== false)) && p.y > bot.entity.position.y + 2) {
      const below = bot.blockAt(p.floored().offset(0, -1, 0))
      if (below?.name === 'air' || below?.name?.endsWith('_leaves')) {
        canopy++
        return false
      }
    }
    return harvest
  })
  if (!nearby) job.uncollected = drops.length + canopy
  if (nearby || tidyHarvest) {
    if (job.sweepId != null && !drops.some(e => e.id === job.sweepId)) {
      job.sweepId = null
      clearGoal(bot, ctx)
      if (nearby) {
        // One short diversion per interval, even if another drop spawns.
        job.nextSweep = now + SWEEP_INTERVAL_MS
        return false
      }
      job.tidySweepUntil = null
    }
    // Tall shafts and crowns can scatter dozens of stacks. Give the whole sweep
    // one travel window, renewed only when a pursued item disappears.
    if (tidyHarvest && now >= (job.tidySweepUntil ??= now + TIDY_SWEEP_MS)) {
      if (job.uncollected) console.log(`deforest drops left=${job.uncollected} canopy=${canopy}`)
      return false
    }
    const pos = bot.entity.position
    drops.sort((a, b) => pos.distanceTo(a.position) - pos.distanceTo(b.position))
  }
  let drop = drops.find(e => e.id === job.sweepId && !tried.has(e.id)) || drops.find(e => !tried.has(e.id))
  if (final && !drop && job.missedItems) {
    // One shared grace period for saplings on verified decaying leaves.
    // Keep watching through the fall, but only walk again on a lower landing.
    let watching = false
    for (const e of drops) {
      const miss = job.missedItems.get(e.id)
      if (!miss || miss.name !== e.getDroppedItem().name.replace(/^minecraft:/, '') || !fits(bot, miss.name)) continue
      const p = e.position.floored()
      const below = bot.blockAt(p.offset(0, -1, 0))
      if (below?.name?.endsWith('_leaves')) {
        const props = below.getProperties?.()
        if (miss.name.endsWith('_sapling') && p.y > bot.entity.position.y &&
            String(props?.persistent) === 'false' && Number(props.distance) === 7) {
          job.decayUntil ??= now + DECAY_WAIT_MS
          miss.watching = true
        }
      } else if (p.y < miss.y && e.position.y - p.y < 0.1 && below?.boundingBox === 'block' && !HAZARDS.has(below.name) && solidBelow(bot, p) &&
          bot.blockAt(p)?.name === 'air' && bot.blockAt(p.offset(0, 1, 0))?.name === 'air') {
        tried.delete(e.id)
        job.missedItems.set(e.id, null) // consume the retry even if the entity disappears
        drop = e
        break
      }
      if (miss.watching) watching = true
    }
    if (!drop && watching && now < job.decayUntil) return true
  }
  if (!drop) {
    if (final && canopy && now < (job.decayUntil ??= now + DECAY_WAIT_MS)) return true
    if (final && drops.length) console.log('deforest drops left ' + drops.map(e => `${e.getDroppedItem().name}@${key(e.position.floored())}`).join(' '))
    return false
  }
  const p = drop.position.floored()
  const name = drop.getDroppedItem().name.replace(/^minecraft:/, '')
  if (job.sweepId !== drop.id) { job.sweepId = drop.id; job.sweepUntil = now + SWEEP_MS; job.itemSide = null }
  // Retarget falling drops without resetting their deadline. After noPath
  // allow one adjacent pickup from a clear, supported cell inside the order.
  const goal = `deforest:item:${drop.id}:${key(p)}`
  if (ctx.lastGoalKey === goal && ctx.lastPathStatus === 'noPath' && !job.itemSide) {
    const side = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => p.offset(x, 0, z))
      .filter(q => q.x >= minX && q.x <= maxX && q.z >= minZ && q.z <= maxZ &&
        !HAZARDS.has(bot.blockAt(q.offset(0, -1, 0))?.name) && solidBelow(bot, q) && bot.blockAt(q)?.name === 'air' && bot.blockAt(q.offset(0, 1, 0))?.name === 'air')
      .sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b))[0]
    if (side) job.itemSide = { goal, side }
  }
  const side = job.itemSide?.goal === goal && job.itemSide.side
  if (HAZARDS.has(bot.blockAt((side || p).offset(0, -1, 0))?.name) || !fits(bot, name) || now >= job.sweepUntil || !walk(bot, ctx, job, side || p, 0, side ? goal + ':side' : goal, now, undefined, SWEEP_MS)) {
    tried.add(drop.id)
    if (!nearby && fits(bot, name)) {
      job.missedItems ??= new Map()
      if (!job.missedItems.has(drop.id)) job.missedItems.set(drop.id, { name, y: p.y })
    }
    job.sweepId = null
    if (nearby) job.nextSweep = now + SWEEP_INTERVAL_MS
    clearGoal(bot, ctx)
  }
  return true
}

// Passes (h0lo.68): rescan the area and go again while a pass cut a log;
// stop when a rescan finds no tree log, or two passes in a row cut nothing.
function endPass(bot, ctx, job, now) {
  if (sweepTick(bot, ctx, job, now)) return
  if (job.tree) return finish(bot, ctx, job, now)
  // An unloaded deferred log (null read) is still there until seen gone.
  const still = job.deferred.filter(t => { const b = bot.blockAt(t.pos); return !b || b.name === t.name })
  let found = []
  if (job.radius > LOCAL_RADIUS) {
    if (job.passCut) { job.survey = surveyChunks(job.bounds); job.unseen = 0; job.surveyed = new Set(still.map(t => String(t.pos))) }
  } else found = remember(job, targets(bot, job.logTypes, job.center, 48, job.bounds, job.bounds, job, ctx))
  const seen = new Set(still.map(t => key(t.pos)))
  const left = [...still, ...found.filter(t => !seen.has(key(t.pos)) && !isOwnPlaced(ctx, bot.blockAt(t.pos)))]
  job.emptyPasses = job.passCut ? 0 : job.emptyPasses + 1
  console.log(`deforest pass ${job.pass} cut=${job.passCut} left=${left.length}`)
  job.deferred = []
  job.leafQueue = null
  if ((!left.length && !job.survey.length) || job.emptyPasses >= 2) {
    if (!job.final && left.length) {
      // Last round: bank the pillar plank reserve before the end line.
      job.final = true
      job.deferred = left
      return
    }
    job.left = left
    finish(bot, ctx, job, now)
    return
  }
  job.pass++
  job.passCut = 0
  job.logs = left
}

module.exports = { MAX_RADIUS, LOCAL_RADIUS, RADIUS_USAGE, prepare, startTree, cancel, pause, tick }
