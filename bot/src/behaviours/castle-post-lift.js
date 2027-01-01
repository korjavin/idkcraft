'use strict'

// One dry bank, six steps for moat posts or up to a stack for the lighthouse.
// No pathfinder building. An interrupted or uncertain climb never retries.
const { setTimeout: delay } = require('node:timers/promises')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const plan = require('../castle')
const access = require('../fleet-access-record')
const cap = require('../fleet-cap-permit')
const { stepGen } = require('../step')
const { clusterAt } = require('../danger')
const { isOwnPlaced, inHouseFootprint, denyReason, structureOwner } = require('./util')

const key = p => [p.x, p.y, p.z].join(',')
const up = new Vec3(0, 1, 0)
const centered = (bot, p) => Math.max(Math.abs(bot.entity.position.x - p.x - 0.5), Math.abs(bot.entity.position.z - p.z - 0.5)) < 0.34
const landed = (bot, p) => centered(bot, p) && bot.entity.onGround && Math.abs(bot.entity.position.y - p.y) < 0.04

async function until(check, ticks) {
  for (let i = 0; i < ticks; i++) {
    if (check()) return true
    await delay(50)
  }
  return check()
}

// Across both planned moat cells, never on a bridge, floor or inside wall.
function bank(bot, ctx, st, x, z, height) {
  const at = plan.absPlan(st.site, st.rot, st.blueprintVersion).at
  const decor = plan.decorPlan(st.site, st.rot, st.blueprintVersion).at
  for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    const p = new Vec3(x + dx, st.site.y - 1, z + dz)
    if (at.get(key(p))?.kind !== 'dig' || bot.blockAt(p)?.name !== 'air') continue
    const base = p.offset(dx, 1, dz)
    const floor = bot.blockAt(base.minus(up))
    if (!['grass_block', 'dirt'].includes(floor?.name) || at.has(key(floor.position)) || decor.has(key(floor.position))) continue
    let clear = true
    for (let h = 0; h <= height + 2; h++) {
      const q = base.offset(0, h, 0)
      if (at.has(key(q)) || decor.has(key(q)) || inHouseFootprint(ctx.home, q) || structureOwner(ctx, q, 'dirt') ||
          plan.anyCastle(ctx, (other, own) => !own && plan.apronOf(other, q))) clear = false
    }
    if (clear) return base
  }
}

// A second bot handles the outside from a dry, isolated column. Work
// down the entire column, clearing each band before removing the footing.
function faceOf(base, pos, prep) {
  const x = base.x - pos.x, z = base.z - pos.z
  // Aim below the canopy when climbing beside or diagonally below a suspended log.
  if (prep && Math.max(Math.abs(x), Math.abs(z)) === 1) return new Vec3(0, -1, 0)
  return Math.abs(x) >= Math.abs(z) ? new Vec3(Math.sign(x), 0, 0) : new Vec3(0, 0, Math.sign(z))
}

function firstHit(bot, feet, pos, face) {
  const eye = feet.offset(0, 1.62, 0)
  const ray = pos.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5)).minus(eye)
  return ray.norm() <= 4.4 && bot.world.raycast(eye, ray.normalize(), 4.4)?.position
}

function visible(bot, feet, pos, face) {
  return pos.equals(firstHit(bot, feet, pos, face) || {})
}

const MAX_TOWER_LIFT = 60
const GOTHIC_LIFT = 40 // Reach the attached blocks at Y108 from grade Y64.
// Prefer another guarded approach after a failed jump. Keep the original
// column available if it is the only safe way to reach a mandatory cut.
const prepJumpFailures = new WeakMap()
const cleanupWalkFailures = new WeakMap()

function startTower(bot, ctx, st, visit, list, hooks) {
  const prep = hooks.prep && st.fleetProject && st.phase === 'prep' && !plan.isLighthouse(st.blueprintVersion)
  const cleanup = hooks.cleanup && st.fleetProject && st.phase === 'complete' && st.blueprintVersion === 200006
  const inside = prep || cleanup
  if ((!inside && !plan.isLighthouse(st.blueprintVersion)) || bot.time?.timeOfDay >= 9000 || bot.health < 16 || !bot.world?.raycast) return false
  const limit = Math.min(cleanup ? GOTHIC_LIFT : MAX_TOWER_LIFT, hooks.dirt())
  const at = inside && plan.absPlan(st.site, st.rot, st.blueprintVersion).at
  const groups = new Map()
  for (const c of list) {
    const aboveRoof = cleanup && c.facade && c.y >= st.site.y + 32
    if (!c.sweepName || c.y < st.site.y + 6 || (!aboveRoof && c.y > st.site.y + limit + 4)) continue
    const radius = cleanup && c.facade ? 4 : 3
    for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
      const wide = x * x + z * z === 16
      const adjacent = prep && c.prep === 'log' && Math.max(Math.abs(x), Math.abs(z)) === 1
      if ((!adjacent && Math.max(Math.abs(x), Math.abs(z)) < 2) || (!wide && x * x + z * z > 10)) continue
      let base = new Vec3(c.x + x, st.site.y, c.z + z)
      // The pitched roof separates the upper tower face from the yard.
      // Start on verified roof planks, leaving the roof itself untouched.
      if (aboveRoof) {
        for (let h = c.y - 1; h >= st.site.y + 25; h--) {
          const q = new Vec3(base.x, h, base.z)
          const b = bot.blockAt(q)
          if (b?.name === 'air') continue
          if (at.get(key(q))?.kind === 'planks' && plan.matches('planks', b?.name)) base = q.plus(up)
          break
        }
      }
      // Follow shallow turf above yard level without excavating the slope.
      if (cleanup && c.facade && base.y === st.site.y) {
        while (base.y < st.site.y + 3 && ['dirt', 'grass_block'].includes(bot.blockAt(base)?.name) && !at.has(key(base))) base = base.plus(up)
        if (base.y > st.site.y && bot.blockAt(base.minus(up))?.name !== 'grass_block') continue
      }
      if (c.y > base.y + limit + (wide ? 3 : 4)) continue
      const id = wide ? 'wide:' + key(base) : key(base)
      if (!groups.has(id)) groups.set(id, { base, cells: [], adjacent, wide })
      groups.get(id).cells.push(c)
    }
  }
  // Ground crews repeatedly timed out walking to roof planks. Keep the
  // longer cooldown only while still below the roof.
  const recent = cleanup && cleanupWalkFailures.get(st)?.filter(f =>
    f.until > Date.now() || (f.roofUntil > Date.now() && bot.entity.position.y < st.site.y + 25))
  const failures = prep ? prepJumpFailures.get(st) : undefined
  // Split crews naturally by approach distance instead of sending every
  // worker to the same largest cluster across the castle.
  const rank = group => cleanup
    ? Math.floor(group.base.distanceTo(bot.entity.position) / 12)
    : failures?.get(key(group.base)) || 0
  const ordered = [...groups.values()].sort((a, b) => Number(a.wide) - Number(b.wide) || rank(a) - rank(b) || Number(a.adjacent) - Number(b.adjacent) || b.cells.length - a.cells.length)
  for (const { base, cells, wide } of ordered) {
    if (!inside && cells.length < 2) break
    if (cleanup && cells.length < 2 && !cells[0].facade) continue
    // Nearby bases share the same approach past a threat. Try another cluster.
    if (recent?.length && recent.some(f => f.base.distanceTo(base) <= 2 * Math.sqrt(10))) continue
    // Inside a live build use only unplanned, dry columns. In particular
    // don't build on a moat that still needs excavating.
    const floor = base.minus(up)
    const roof = cleanup && floor.y >= st.site.y + 25 && at.get(key(floor))?.kind === 'planks' &&
      plan.matches('planks', bot.blockAt(floor)?.name)
    if (inside ? !plan.inFootprint(st, base) || (!roof && at.has(key(floor))) : plan.inFootprint(st, base)) continue
    if (!roof && !['grass_block', 'dirt', 'cobblestone', 'stone'].includes(bot.blockAt(floor)?.name)) continue
    if (plan.anyCastle(ctx, (other, own) => !own && plan.apronOf(other, base))) continue
    // When stairs block the closer shafts, aim from four blocks out.
    // Rise one extra step to keep the near face within guarded reach.
    let height = Math.max(...cells.map(c => c.y)) - base.y - (wide ? 3 : 4)
    if (height > limit) continue
    for (let h = 0; h <= height + 2; h++) {
      const q = base.offset(0, h, 0)
      if ((inside && at.has(key(q))) || (cleanup && plan.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(key(q))) || inHouseFootprint(ctx.home, q) || structureOwner(ctx, q, 'dirt') || bot.blockAt(q)?.name !== 'air') {
        height = h - 3
        break
      }
    }
    if (height < 2) continue
    const targets = new Map()
    const seen = []
    let leaf
    for (const c of cells) {
      if (c.y > base.y + height + 4) continue
      const pos = new Vec3(c.x, c.y, c.z)
      targets.set(pos, c.sweepName)
      // On a retry the actual jump line can pass through a different leaf
      // than the ray from the block centre, especially at diagonal corners.
      const origin = prep && landed(bot, base) ? bot.entity.position : base.offset(0.5, 0, 0.5)
      const feet = origin.offset(0, Math.min(height, c.y - base.y - 1), 0)
      const hit = firstHit(bot, feet, pos, faceOf(base, pos, hooks.prep))
      if (pos.equals(hit || {})) seen.push(c)
      else if (prep && hit && !leaf && c.prep === 'log' && c.sweepName.endsWith('_log')) {
        // Only open the first natural leaf blocking this exact required log.
        const name = c.sweepName.replace(/_log$/, '_leaves')
        const valid = () => {
          const b = bot.blockAt(hit)
          const props = b?.getProperties?.()
          return b?.name === name && String(props?.persistent) === 'false' && String(props.waterlogged) === 'false' &&
            !b.isWaterlogged && !isOwnPlaced(ctx, b) && plan.inFootprint(st, hit) && !at.has(key(hit)) &&
            !plan.decorPlan(st.site, st.rot, st.blueprintVersion).at.has(key(hit)) &&
            !inHouseFootprint(ctx.home, hit) && !structureOwner(ctx, hit, name, props) &&
            hooks.post(pos, c.sweepName) && hooks.post(hit, name) &&
            hit.equals(firstHit(bot, feet, pos, faceOf(base, pos, hooks.prep)) || {})
        }
        if (valid() && visible(bot, feet, hit, faceOf(base, hit, hooks.prep))) leaf = { hit, name, valid, c }
      }
    }
    if (!seen.length && leaf) {
      targets.set(leaf.hit, leaf.name)
      const guarded = { ...hooks, post: (p, name) => p === leaf.hit ? leaf.valid() : hooks.post(p, name) }
      if (start(bot, ctx, st, visit, leaf.c, guarded, { base, height, targets })) return true
    }
    // Finish sparse pairs from a short dry lift. Keep the larger minimum for tall climbs.
    if (seen.length >= (prep || (cleanup && seen.some(c => c.facade)) ? 1 : height <= 12 ? 2 : 3) && start(bot, ctx, st, visit, seen[0], hooks, { base, height, targets })) return true
  }
  return false
}

function start(bot, ctx, st, visit, c, hooks, tower) {
  if (process.env.BOT_BODY !== 'baritone' || !bot.supportsGuardedDig || !bot._placedTrackInstalled ||
      !bot.world?.raycast || !bot.game?.dimension || !bot.entity?.onGround || bot.entity.isInWater || visit.liftSpent) return false
  const post = visit.posts?.get(`${c.x},${c.z}`)
  if (!tower && !post?.ys.size) return false
  const height = tower?.height ?? Math.max(...post.ys) - st.site.y - 4
  if (height < 1 || height > (tower ? MAX_TOWER_LIFT : 6) || hooks.dirt() < height) return false
  const base = tower?.base || bank(bot, ctx, st, c.x, c.z, height)
  if (!base || clusterAt(ctx, base, Date.now()) || bot.time?.timeOfDay >= 11500) return false
  const dimension = bot.game.dimension
  const column = bot.world?.getColumnAt?.(base)
  const ground = bot.blockAt(base.minus(up))
  const bottom = ground?.stateId
  const grass = ground?.name === 'grass_block'
  const targets = tower ? [...tower.targets.keys()] : [...post.ys].map(y => new Vec3(c.x, y, c.z))
  const expected = pos => tower ? tower.targets.get(pos) : post.name
  const gen = stepGen(ctx)
  const owned = []
  const current = () => hooks.current() && bot.game.dimension === dimension && (!st.dimension || st.dimension === dimension) &&
    bot.world?.getColumnAt?.(base) === column && ctx.work && !ctx.paused && !ctx.lead && ctx.step === 'castle' && ctx.body?.owner === 'work' &&
    !bot.entity.isInWater && !bot.isSleeping && bot.health > 0 && !bot.currentWindow
  const safe = (retreat = false) => {
    if (!current()) return false
    const floor = bot.blockAt(base.minus(up))
    // A confirmed Gothic post shades its grass footing. Solid dirt still
    // supports the climb. Keep checking every owned step and the full shaft.
    const shaded = hooks.cleanup && st.blueprintVersion === 200006 && owned.length > 0
    if (floor?.stateId !== bottom && !(tower && (retreat || shaded) && grass &&
      floor?.name === 'dirt' && floor.boundingBox === 'block')) return false
    const entities = [...Object.values(bot.entities || {}), ...Object.values(bot.players || {}).map(p => p?.entity)]
    // A one-step descent only needs the confirmed block under our feet
    // and its landing. A mob beside the base or a changed upper cell
    // must not strand the worker halfway down.
    if (tower && retreat && owned.length) {
      const p = base.offset(0, owned.length - 1, 0)
      const block = bot.blockAt(p)
      return block?.stateId === owned.at(-1) && isOwnPlaced(ctx, block) &&
        !access.protects(bot, st, p) && !cap.inspect(cap.read(bot, st), p, block) &&
        !entities.some(e => e?.position && e !== bot.entity && e.name !== 'item' &&
          Math.abs(e.position.y - p.y) < 2 && Math.hypot(e.position.x - p.x - 0.5, e.position.z - p.z - 0.5) < 0.9)
    }
    if (entities.some(e => e?.position && e !== bot.entity && e.name !== 'item' && e.position.y >= base.y - 1 &&
      e.position.y <= base.y + height + 3 && Math.hypot(e.position.x - base.x - 0.5, e.position.z - base.z - 0.5) < 1.6)) return false
    const policy = cap.read(bot, st)
    const reserved = access.snapshot(bot, st)
    if (reserved.error) return false
    for (let i = 0; i <= height + 2; i++) {
      const p = base.offset(0, i, 0)
      const block = bot.blockAt(p)
      if (!block || reserved.reserved.has(key(p)) || cap.inspect(policy, p, block)) return false
      if (i < owned.length ? block.stateId !== owned[i] || !isOwnPlaced(ctx, block) : block.name !== 'air') return false
      // A neighbouring solid wall is normal beside a tall tower.
      // Only the occupied column needs headroom.
      if (tower) continue
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        if ((dx || dz) && bot.blockAt(p.offset(dx, 0, dz))?.name !== 'air') return false
      }
    }
    return true
  }
  if (!column || !Number.isInteger(bottom) || !safe() || !hooks.post(c, tower ? c.sweepName : post.name)) return false
  visit.liftSpent = true
  let soilChanged = false
  let descending = false, down = false, started = false, jumping = false, walk
  const since = Date.now()
  const budget = tower ? 90000 + height * 3000 : 90000
  const releaseJump = () => {
    if (jumping) bot.setControlState('jump', false)
    jumping = false
  }
  const finish = why => {
    if (!visit.lift) return
    releaseJump()
    if (walk && bot.pathfinder.goal === walk) bot.pathfinder.setGoal(null)
    if (why === 'walk-timeout' && tower && hooks.cleanup) {
      const now = Date.now()
      const recent = (cleanupWalkFailures.get(st) || []).filter(f => f.until > now || f.roofUntil > now)
      const roofUntil = base.y > st.site.y + 25 ? now + 600000 : 0
      cleanupWalkFailures.set(st, [...recent, { base, until: now + 120000, roofUntil }])
    }
    visit.lift = visit.cancelLift = null
    console.log(`castle post lift end=${why} remaining=${owned.length} base=${key(base)}`)
  }
  visit.cancelLift = () => finish('cancelled')
  const retreat = why => {
    if (tower && visit.lift && !down) {
      if (hooks.prep && why === 'jump') {
        const failed = prepJumpFailures.get(st) || new Map()
        failed.set(key(base), Date.now())
        prepJumpFailures.set(st, failed)
      }
      console.log(`castle post lift retreat=${why} base=${key(base)} height=${owned.length}/${height} hand=${bot.heldItem?.name || 'empty'} eating=${!!ctx.eatInFlight}`)
    }
    down = true
  }
  let stage
  let retriedJump = false
  const climb = async (p, live) => {
    stage = 'dirt'
    const item = bot.inventory.items().find(i => i.name === 'dirt' && i.count > 0)
    if (!item || hooks.dirt() < height - owned.length) return false
    stage = 'equip'
    await bot.equip(item, 'hand')
    if (!live() || !landed(bot, p) || !safe()) return false
    const below = bot.blockAt(p.minus(up))
    const before = hooks.dirt()
    const canPlace = () => live() && centered(bot, p) && bot.entity.position.y >= p.y + 1 &&
      bot.heldItem?.name === 'dirt' && hooks.post(c, tower ? c.sweepName : post.name) && safe()
    let receipt
    const placed = (old, next) => {
      if (old?.name === 'air' && next?.name === 'dirt' && next.position?.equals(p)) receipt = next.stateId
    }
    const attempt = tower && { pos: p, name: 'dirt', dimension }
    bot.on('blockPlaced', placed)
    try {
      stage = 'jump'
      jumping = true
      bot.setControlState('jump', true)
      if (!await until(() => !live() || bot.entity.position.y >= p.y + 1, 10)) {
        // Retry one missed jump per prep trip on the next tick, before any placement.
        if (hooks.prep && !retriedJump && owned.length && live() && landed(bot, p) && safe()) {
          retriedJump = true
          console.log(`castle prep lift retry jump base=${key(base)} height=${owned.length}`)
          return true
        }
        return false
      }
      if (!canPlace()) return false
      // The persisted access ledger can still identify the support if
      // the bot disconnects before it rides the column back down.
      stage = 'place'
      if (attempt) ctx.towerPlacement = attempt
      await bot.placeBlock(below, up, { canPlace })
    } finally {
      if (attempt && ctx.towerPlacement === attempt) ctx.towerPlacement = null
      bot.removeListener('blockPlaced', placed)
      releaseJump()
    }
    stage = 'landing'
    if (!await until(() => !live() || (landed(bot, p.plus(up)) && hooks.dirt() === before - 1), 20)) return false
    const b = bot.blockAt(p)
    stage = 'receipt'
    if (!live() || b?.name !== 'dirt' || receipt !== b.stateId || !isOwnPlaced(ctx, b) || !Number.isInteger(b.stateId)) return false
    owned.push(b.stateId)
    return true
  }
  // The bridge's guarded dig refuses a player above the target. For the
  // one-block descent use the same feet check as riding down owned litter.
  const descend = async (p, live) => {
    const below = p.minus(up)
    const b = bot.blockAt(below)
    const canDig = () => live() && landed(bot, p) && safe(true) && b.name === 'dirt' &&
      bot.blockAt(below.minus(up))?.boundingBox === 'block' && !denyReason(bot, b, ctx, below)
    if (!canDig()) return false
    await bot.dig(b, undefined, up, canDig)
    if (!live() || bot.blockAt(below)?.name !== 'air') return false
    owned.pop()
    return until(() => landed(bot, below), 20)
  }
  const cut = async (p, pos, live) => {
    const b = bot.blockAt(pos)
    // Match the exact single-cell apron exemption used by castle digCell.
    // The sweep predicate is rechecked on every guard invocation.
    const clear = { ...ctx, castleClear: true }
    if (tower) clear.placedByBot = new Set([key(pos)])
    const face = faceOf(base, pos, hooks.prep)
    const canDig = () => {
      if (!live() || !landed(bot, p) || !safe() || !hooks.post(pos, expected(pos)) || access.protects(bot, st, pos) ||
          cap.inspect(cap.read(bot, st), pos, b) || denyReason(bot, b, clear)) return false
      return visible(bot, bot.entity.position, pos, face)
    }
    if (!canDig()) return false
    await bot.dig(b, undefined, face, canDig, { expectedStateId: b.stateId, dimension, consume: canDig })
    if (!live() || bot.blockAt(pos)?.name !== 'air') return false
    hooks.progress(pos)
    return true
  }
  if (tower) visit.aloft = () => !!visit.lift && owned.length > 0 && current()
  if (tower) visit.retreat = () => {
    if (!visit.aloft() || Date.now() - since >= budget + 30000) return false
    retreat('requested')
    return true
  }
  visit.lift = () => {
    if (!down && hooks.released?.()) {
      if (!owned.length) return finish('reassigned')
      retreat('reassigned')
    }
    if ((soilChanged || (descending && hooks.cleanup && grass)) && !owned.length && current() && landed(bot, base)) return finish('ground')
    if (!safe()) {
      // Stop extending the column and recover confirmed steps immediately.
      if (tower && owned.length && current() && landed(bot, base.offset(0, owned.length, 0)) && Date.now() - since < budget + 30000) {
        const dirt = grass && bot.blockAt(base.minus(up))?.name === 'dirt'
        retreat(dirt ? 'grass-to-dirt' : 'unsafe')
        if (!safe(true)) return
        if (dirt) soilChanged = true
      } else return finish('unsafe')
    }
    if (!started) {
      // A departure from the residence can take a detour around the wall.
      const walking = tower && walk && bot.pathfinder.goal === walk && bot.pathfinder.isMoving()
      if (Date.now() - since > (walking ? 90000 : 30000) && !landed(bot, base)) return finish('walk-timeout')
      if (!landed(bot, base)) {
        if (!walk) {
          walk = new goals.GoalBlock(base.x, base.y, base.z)
          if (tower) walk.tidyWalk = true
          if (tower && hooks.cleanup) walk.cleanupLiftWalk = true
          bot.pathfinder.setGoal(walk)
        }
        return
      }
      bot.pathfinder.setGoal(null)
      started = true
      if (bot.pathfinder.isMoving()) return
    }
    if (Date.now() - since > budget) retreat('timeout')
    else if (stepGen(ctx) !== gen) retreat('step-change')
    else if (bot.time?.timeOfDay >= 12000) retreat('night')
    const p = base.offset(0, owned.length, 0)
    if (bot.pathfinder.isMoving() || !landed(bot, p)) return finish('displaced')
    // The equip guard queues a hand change, but cannot serialize a whole
    // jump or dig with a meal. Wait here on the confirmed footing.
    if (ctx.eatInFlight) return
    const rising = !down && !descending && owned.length < height
    const target = targets.filter(q => bot.blockAt(q)?.name === expected(q) &&
      (!tower || rising || visible(bot, bot.entity.position, q, faceOf(base, q, hooks.prep))))
      .sort((a, b) => Math.abs(a.y - p.y - 1) - Math.abs(b.y - p.y - 1))[0]
    // At a tall tower a clear view runs out long before the queue.
    // Lower one step and look again. A release or failed action still
    // descends directly without taking on more work.
    if (!target && !tower) down = true
    const cleaning = down || !target
    if (cleaning) descending = true
    if (cleaning && !owned.length) return finish('ground')
    const placing = rising && !cleaning
    const actionGen = stepGen(ctx)
    hooks.flight(placing ? 'placeInFlight' : 'digInFlight', async active => {
      if (ctx.castleFlight) ctx.castleFlight.lift = true
      stage = cleaning ? 'descend' : 'cut'
      const live = () => active() && current() && stepGen(ctx) === actionGen && !bot.pathfinder.isMoving()
      let ok = false
      try {
        ok = await (placing ? climb(p, live) : cleaning ? descend(p, live) : cut(p, target, live))
      } finally {
        if (cleaning && !ok) finish('descent-failed')
        else if (!ok) retreat(stage)
      }
    })
  }
  console.log(`castle post lift start base=${key(base)} height=${height}`)
  visit.lift()
  return true
}

module.exports = { start, startTower, MAX_TOWER_LIFT, GOTHIC_LIFT }
