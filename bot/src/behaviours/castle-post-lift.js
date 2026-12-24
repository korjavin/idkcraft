'use strict'

// One dry bank, at most six confirmed dirt steps for moat posts or eight for tower litter.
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
// from one stance, with at least three matching targets per trip.
function towerPosts(st, list, dirt) {
  const groups = new Map()
  for (const c of list) {
    if (!c.sweepName || c.y < st.site.y + 6 || c.y > st.site.y + Math.min(8, dirt) + 4) continue
    const id = [c.x, c.z, c.sweepName].join(',')
    if (!groups.has(id)) groups.set(id, { c, name: c.sweepName, ys: new Set() })
    groups.get(id).ys.add(c.y)
  }
  return [...groups.values()].filter(g => g.ys.size >= 3).sort((a, b) => b.ys.size - a.ys.size)
}

function startTower(bot, ctx, st, visit, list, hooks) {
  if (!plan.isLighthouse(st.blueprintVersion) || bot.time?.timeOfDay >= 9000 || bot.health < 16) return false
  for (const post of towerPosts(st, list, hooks.dirt())) {
    const { c } = post
    const height = Math.max(...post.ys) - st.site.y - 4
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const base = new Vec3(c.x + dx, st.site.y, c.z + dz)
      if (plan.inFootprint(st, base) || !['grass_block', 'dirt', 'cobblestone', 'stone'].includes(bot.blockAt(base.minus(up))?.name)) continue
      if (plan.anyCastle(ctx, (other, own) => !own && plan.apronOf(other, base))) continue
      let clear = true
      for (let h = 0; h <= height + 2; h++) {
        const q = base.offset(0, h, 0)
        if (inHouseFootprint(ctx.home, q) || structureOwner(ctx, q, 'dirt') || bot.blockAt(q)?.name !== 'air') { clear = false; break }
      }
      if (clear && start(bot, ctx, st, visit, c, hooks, { base, post })) return true
    }
  }
  return false
}

function start(bot, ctx, st, visit, c, hooks, tower) {
  if (process.env.BOT_BODY !== 'baritone' || !bot.supportsGuardedDig || !bot._placedTrackInstalled ||
      !bot.world?.raycast || !bot.game?.dimension || !bot.entity?.onGround || bot.entity.isInWater || visit.liftSpent) return false
  const post = tower?.post || visit.posts?.get(`${c.x},${c.z}`)
  if (!post || !post.ys.size) return false
  const height = Math.max(...post.ys) - st.site.y - 4
  if (height < 1 || height > (tower ? 8 : 6) || hooks.dirt() < height) return false
  const base = tower?.base || bank(bot, ctx, st, c.x, c.z, height)
  if (!base || clusterAt(ctx, base, Date.now()) || bot.time?.timeOfDay >= 11500) return false
  const dimension = bot.game.dimension
  const column = bot.world?.getColumnAt?.(base)
  const bottom = bot.blockAt(base.minus(up)).stateId
  const targets = [...post.ys].map(y => new Vec3(c.x, y, c.z))
  const gen = stepGen(ctx)
  const owned = []
  const current = () => hooks.current() && bot.game.dimension === dimension && (!st.dimension || st.dimension === dimension) &&
    bot.world?.getColumnAt?.(base) === column && ctx.work && !ctx.paused && !ctx.lead && ctx.step === 'castle' && ctx.body?.owner === 'work' &&
    !bot.entity.isInWater && !bot.isSleeping && bot.health > 0 && !bot.currentWindow
  const safe = () => {
    if (!current() || bot.blockAt(base.minus(up))?.stateId !== bottom) return false
    const entities = [...Object.values(bot.entities || {}), ...Object.values(bot.players || {}).map(p => p?.entity)]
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
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        if ((dx || dz) && bot.blockAt(p.offset(dx, 0, dz))?.name !== 'air') return false
      }
    }
    return true
  }
  if (!column || !Number.isInteger(bottom) || !safe() || !hooks.post(c, post.name)) return false
  visit.liftSpent = true
  let down = false, started = false, jumping = false, walk
  const since = Date.now()
  const releaseJump = () => {
    if (jumping) bot.setControlState('jump', false)
    jumping = false
  }
  const finish = why => {
    if (!visit.lift) return
    releaseJump()
    if (walk && bot.pathfinder.goal === walk) bot.pathfinder.setGoal(null)
    visit.lift = visit.cancelLift = null
    console.log(`castle post lift end=${why} remaining=${owned.length} base=${key(base)}`)
  }
  visit.cancelLift = () => finish('cancelled')
  const climb = async (p, live) => {
    const item = bot.inventory.items().find(i => i.name === 'dirt' && i.count > 0)
    if (!item || hooks.dirt() < height - owned.length) return false
    await bot.equip(item, 'hand')
    if (!live() || !landed(bot, p) || !safe()) return false
    const below = bot.blockAt(p.minus(up))
    const before = hooks.dirt()
    const canPlace = () => live() && centered(bot, p) && bot.entity.position.y >= p.y + 1 &&
      bot.heldItem?.name === 'dirt' && hooks.post(c, post.name) && safe()
    let receipt
    const placed = (old, next) => {
      if (old?.name === 'air' && next?.name === 'dirt' && next.position?.equals(p)) receipt = next.stateId
    }
    bot.on('blockPlaced', placed)
    try {
      jumping = true
      bot.setControlState('jump', true)
      if (!await until(() => !live() || bot.entity.position.y >= p.y + 1, 10) || !canPlace()) return false
      await bot.placeBlock(below, up, { canPlace })
    } finally {
      bot.removeListener('blockPlaced', placed)
      releaseJump()
    }
    if (!await until(() => !live() || (landed(bot, p.plus(up)) && hooks.dirt() === before - 1), 20)) return false
    const b = bot.blockAt(p)
    if (!live() || b?.name !== 'dirt' || receipt !== b.stateId || !isOwnPlaced(ctx, b) || !Number.isInteger(b.stateId)) return false
    owned.push(b.stateId)
    return true
  }
  // The bridge's guarded dig refuses a player above the target. For the
  // one-block descent use the same feet check as riding down owned litter.
  const descend = async (p, live) => {
    const below = p.minus(up)
    const b = bot.blockAt(below)
    const canDig = () => live() && landed(bot, p) && safe() && b.name === 'dirt' &&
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
    const face = new Vec3((base.x - pos.x) / 2, 0, (base.z - pos.z) / 2)
    const canDig = () => {
      if (!live() || !landed(bot, p) || !safe() || !hooks.post(pos, post.name) || access.protects(bot, st, pos) ||
          cap.inspect(cap.read(bot, st), pos, b) || denyReason(bot, b, clear)) return false
      const eye = bot.entity.position.offset(0, 1.62, 0)
      const ray = pos.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5)).minus(eye)
      return ray.norm() <= 4.4 && pos.equals(bot.world.raycast(eye, ray.normalize(), 4.4)?.position || {})
    }
    if (!canDig()) return false
    await bot.dig(b, undefined, face, canDig, { expectedStateId: b.stateId, dimension, consume: canDig })
    if (!live() || bot.blockAt(pos)?.name !== 'air') return false
    hooks.progress(pos)
    return true
  }
  visit.lift = () => {
    if (!safe()) {
      // A passer-by can interrupt the climb. Keep the confirmed steps
      // while stationary and only descend once the bank is clear again.
      if (tower && owned.length && current() && landed(bot, base.offset(0, owned.length, 0)) && Date.now() - since < 120000) {
        down = true
        return
      }
      return finish('unsafe')
    }
    if (!started) {
      if (Date.now() - since > 30000) return finish('walk-timeout')
      if (!landed(bot, base)) {
        if (!walk) {
          walk = new goals.GoalBlock(base.x, base.y, base.z)
          if (tower) walk.tidyWalk = true
          bot.pathfinder.setGoal(walk)
        }
        return
      }
      bot.pathfinder.setGoal(null)
      started = true
      if (bot.pathfinder.isMoving()) return
    }
    if (Date.now() - since > 90000 || stepGen(ctx) !== gen || bot.time?.timeOfDay >= 12000) down = true
    const p = base.offset(0, owned.length, 0)
    if (bot.pathfinder.isMoving() || !landed(bot, p)) return finish('displaced')
    const rising = !down && owned.length < height
    const target = targets.filter(q => bot.blockAt(q)?.name === post.name)
      .sort((a, b) => Math.abs(a.y - p.y - 1) - Math.abs(b.y - p.y - 1))[0]
    if (!target) down = true
    if (down && !owned.length) return finish('ground')
    const placing = rising && !down
    const cleaning = down
    const actionGen = stepGen(ctx)
    hooks.flight(placing ? 'placeInFlight' : 'digInFlight', async active => {
      const live = () => active() && current() && stepGen(ctx) === actionGen && !bot.pathfinder.isMoving()
      let ok = false
      try {
        ok = await (placing ? climb(p, live) : cleaning ? descend(p, live) : cut(p, target, live))
      } finally {
        if (cleaning && !ok) finish('descent-failed')
        else if (!ok) down = true
      }
    })
  }
  console.log(`castle post lift start base=${key(base)} height=${height}`)
  visit.lift()
  return true
}

module.exports = { start, startTower }
