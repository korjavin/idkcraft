'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const bp = require('../src/castle')
const castle = require('../src/behaviours/castle')
const fleet = require('../src/fleet-castle')
const { failReason } = require('../src/step')

function tower(t) {
  t.mock.method(fleet, 'isCurrent', () => true)
  const site = { x: 0, y: 64, z: 0 }
  const blueprintVersion = bp.lighthouseVersion(90)
  const { cells, at } = bp.absPlan(site, 0, blueprintVersion)
  const total = cells.filter(c => bp.isPlaceTarget(c.kind)).length
  const st = { site, blueprintVersion, rot: 0, phase: 'prep', fleetProject: true, blocked: {}, progress: { done: total - 3, total } }
  const ctx = { castle: st, step: 'castle' }
  const names = { stone: 'cobblestone', planks: 'oak_planks', stairs: 'oak_stairs', door: 'oak_door', torch: 'torch', fence: 'oak_fence', air: 'air' }
  const missing = new Set()
  const unknown = new Set()
  // These three solid prep obstructions have no blueprint index. A requested
  // air clearance here says nothing about the three missing progress credits.
  const extra = new Set(['6,142,0', '7,142,0', '7,142,1'])
  for (const key of extra) assert.ok(!at.has(key))
  const bot = {
    // mineflayer-pathfinder/lib/goals.js GoalPlaceBlock reads adjacent shapes.
    world: { getBlock: p => bot.blockAt(p) },
    entity: { position: new Vec3(5, site.y, 1), onGround: true },
    inventory: { items: () => [{ name: 'cobblestone', count: 64 }, { name: 'oak_planks', count: 64 }] },
    players: {}, entities: {}, chat() {},
    pathfinder: { isMoving: () => false, setGoal(g) { this.goal = g } },
    dig: t.mock.fn(),
    // Mineflayer docs/api.md bot.blockAt and prismarine-block getProperties.
    blockAt(p) {
      const key = [p.x, p.y, p.z].join(',')
      const c = at.get(key)
      if (unknown.has(c)) return null
      const name = extra.has(key) ? 'birch_planks' : p.y < site.y ? 'dirt' : !c || missing.has(c) ? 'air'
        : names[bp.LIGHTHOUSE_MATERIALS[c.kind]?.fallback || c.kind]
      const empty = ['air', 'torch'].includes(name)
      return { position: p, name, boundingBox: empty ? 'empty' : 'block', shapes: empty ? [] : [[0, 0, 0, 1, 1, 1]],
        getProperties: () => c?.face ? { facing: bp.faceName(c.face), half: 'bottom' } : {} }
    },
  }
  return { bot, ctx, st, missing, unknown, cells, total, extra }
}

function stacked(t) {
  const scene = tower(t)
  const { st, cells, missing, extra } = scene
  extra.clear()
  st.phase = 'body'
  const base = cells.find(c => c.kind === 'white_stripe' && c.dy === 3)
  const above = dy => cells.find(c => c.x === base.x && c.z === base.z && c.dy === dy)
  const lower = above(4), upper = above(5)
  for (const c of [base, lower, upper]) missing.add(c)
  return { ...scene, base, lower, upper }
}

test('stacked fleet stripes fetch the missing support, then aim at the lowest funded cell', t => {
  const { bot, ctx, st, base, lower, missing } = stacked(t)
  bot.inventory.items = () => [{ name: 'oak_planks', count: 64 }]
  assert.equal(castle.peek(bot, st, Date.now(), ctx).cell, base)
  castle(bot, ctx)
  assert.equal(failReason(ctx.stepStatus), 'no-white_stripe')
  assert.deepEqual(st.blocked, {})
  missing.delete(base)
  assert.equal(castle.peek(bot, st, Date.now(), ctx).cell, lower)
  castle(bot, ctx)
  assert.equal(ctx.castleGoalIdx, lower.idx)
})

test('blocked fleet supports yield without strikes and a peer placement immediately unlocks work', t => {
  const { bot, ctx, st, base, lower, missing, cells } = stacked(t)
  const key = `${st.blueprintVersion}:${base.idx}`
  st.blocked[key] = { until: Infinity, tries: 1, why: 'unreachable' }
  assert.equal(castle.menuFact(bot, ctx), 'blocked')
  castle(bot, ctx)
  assert.equal(failReason(ctx.stepStatus), 'blocked')
  assert.deepEqual(Object.keys(st.blocked), [key])
  assert.equal(st.phase, 'body')
  const ready = cells.find(c => c.kind === lower.kind && c.y === lower.y && c !== lower)
  missing.add(ready)
  ctx.castleNearIdx = lower.idx
  bot.entity.position = new Vec3(lower.x + 1.5, lower.y, lower.z + 0.5)
  assert.equal(castle.peek(bot, st, Date.now(), ctx).cell, ready)
  missing.delete(ready)
  missing.delete(base)
  bot.entity.position = new Vec3(5, st.site.y, 1)
  castle(bot, ctx)
  assert.equal(ctx.castleGoalIdx, lower.idx)
  assert.deepEqual(st.blocked, {})
  assert.equal(bot.dig.mock.callCount(), 0)
})

test('a loaded shared lighthouse reconciles stale progress despite unrelated high prep obstructions', t => {
  const { bot, ctx, st, total } = tower(t)
  castle(bot, ctx)
  assert.equal(st.progress.done, total)
  assert.equal(st.phase, 'complete')
  assert.equal(bot.dig.mock.callCount(), 0)
})

test('real upper holes start a plan approach instead of retrying an air clearance', t => {
  const { bot, ctx, st, missing, cells, total } = tower(t)
  for (const c of cells.filter(c => c.kind === 'planks').slice(-3)) missing.add(c)
  for (const c of missing) st.blocked[`${st.blueprintVersion}:${c.idx}`] = { why: 'unreachable', tries: 1, until: 0 }
  castle(bot, ctx)
  assert.equal(st.phase, 'body')
  assert.equal(st.progress.done, total - 3)
  assert.ok(missing.has(cells[ctx.castleGoalIdx]))
  assert.ok(bot.pathfinder.goal.facesPos.length)
  ctx.lastPathStatus = 'noPath'
  castle(bot, ctx)
  assert.ok(ctx.castleFar.build)
  assert.ok(!ctx.ownBreakUntil)
  castle(bot, ctx)
  assert.ok(missing.has(cells[ctx.castleGoalIdx]))
  assert.equal(bot.dig.mock.callCount(), 0)
})

test('unread plan cells cannot confirm a shared lighthouse', t => {
  const { bot, ctx, st, unknown, cells } = tower(t)
  unknown.add(cells.find(c => c.kind === 'lamp'))
  castle(bot, ctx)
  assert.equal(st.phase, 'prep')
  assert.ok(st.progress.done < st.progress.total)
})

test('a stale count cannot bypass grading on a missing lower course', t => {
  const { bot, ctx, st, missing, cells } = tower(t)
  missing.add(cells.find(c => c.kind === 'white_stripe'))
  castle(bot, ctx)
  assert.equal(st.phase, 'prep')
})

test('the elevated block does not hide a ground obstruction in the same column', t => {
  const { bot, ctx, st, extra } = tower(t)
  extra.add('6,64,0')
  castle(bot, ctx)
  assert.equal(st.phase, 'prep')
  assert.deepEqual(ctx.castlePrep.list.map(c => c.y), [st.site.y])
})

test('a paused member never starts an approach during reconciliation', t => {
  const { bot, ctx, st, missing, cells } = tower(t)
  missing.add(cells.find(c => c.kind === 'lamp'))
  ctx.paused = true
  castle(bot, ctx)
  assert.equal(st.phase, 'prep')
  assert.ok(!bot.pathfinder.goal)
  assert.equal(bot.dig.mock.callCount(), 0)
})
