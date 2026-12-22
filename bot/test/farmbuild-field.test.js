'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const farmbuild = require('../src/behaviours/farmbuild')
const { goalFsm, MENU } = require('../src/goal')
const { failReason } = require('../src/step')
const { FIELD, WATER, PLAN } = require('../src/farm-plan')

function fixture(t) {
  const body = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (body == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = body })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const site = { x: 0, y: 64, z: 0, prep: [] }
  const fb = { site, built: true, fenceSwept: true }
  const ctx = { step: 'farmbuild', stepStatus: 'running', farmBuild: fb }
  const goals = []
  const bot = {
    entity: { position: new Vec3(-50, site.y, 0) },
    inventory: { items: () => [{ name: 'wheat_seeds', count: 1 }, { name: 'oak_fence', count: 4 }] },
    pathfinder: { setGoal: (g) => goals.push(g), isMoving: () => false },
    // Only the four approaches beside the field are loaded.
    blockAt(p) {
      const side = p.z === WATER.dz && [FIELD.x0 - 1, FIELD.x1 + 1].includes(p.x)
      const end = p.x === WATER.dx && [FIELD.z0 - 1, FIELD.z1 + 1].includes(p.z)
      if (!side && !end) return null
      return p.y < site.y ? { name: 'grass_block', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }
    },
  }
  return { bot, ctx, fb, goals }
}

it('h0lo.100: a failed approach yields to gathering, then retries from another side', (t) => {
  const { bot, ctx, fb, goals } = fixture(t)
  const facts = { time: 'day', logs: 0, planks: 0, home: 'built' }
  farmbuild(bot, ctx)
  t.mock.timers.tick(61000)
  farmbuild(bot, ctx)
  assert.equal(failReason(ctx.stepStatus), 'cannot-reach-field')
  assert.equal(fb.built, true)
  const options = ['farmbuild', 'gather'].filter((s) => MENU[s].feasible(facts, bot, ctx))
  assert.deepEqual(options, ['gather'])
  assert.equal(goalFsm(facts, options), 'gather')
  bot.entity.position = new Vec3(FIELD.x0 - 1, fb.site.y, WATER.dz)
  assert.equal(MENU.farmbuild.feasible(facts, bot, ctx), true)
  bot.entity.position = new Vec3(-50, fb.site.y, 0)
  t.mock.timers.tick(600000)
  assert.equal(MENU.farmbuild.feasible(facts, bot, ctx), true)
  ctx.stepStatus = 'running'
  farmbuild(bot, ctx)
  assert.deepEqual(goals.map((g) => g.x), [FIELD.x0 - 1, FIELD.x1 + 1])
  for (let trip = 2; trip <= 4; trip++) {
    t.mock.timers.tick(61000)
    farmbuild(bot, ctx)
    assert.equal(failReason(ctx.stepStatus), 'cannot-reach-field')
    t.mock.timers.tick(600000)
    if (trip === 4) {
      assert.equal(MENU.farmbuild.feasible(facts, bot, ctx), false)
      t.mock.timers.tick(3000000)
    }
    assert.equal(MENU.farmbuild.feasible(facts, bot, ctx), true)
    ctx.stepStatus = 'running'
    farmbuild(bot, ctx)
  }
  assert.deepEqual(goals.map((g) => [g.x, g.z]), [
    [FIELD.x0 - 1, WATER.dz], [FIELD.x1 + 1, WATER.dz],
    [WATER.dx, FIELD.z0 - 1], [WATER.dx, FIELD.z1 + 1], [FIELD.x0 - 1, WATER.dz],
  ])
})

it('h0lo.100: a stalled fence gives way to the next loaded repair', (t) => {
  const { bot, ctx, fb } = fixture(t)
  const [first, next] = PLAN.filter((c) => c.phase === 'field' && c.kind === 'fence')
  bot.blockAt = (p) => p.y === fb.site.y && p.x === first.dx && [first.dz, next.dz].includes(p.z)
    ? { name: 'air', boundingBox: 'empty', position: p } : null
  fb.fieldMiss = { stands: [], until: Date.now() + 600000 }
  assert.equal(MENU.farmbuild.feasible({ time: 'day' }, bot, ctx), true)
  bot.entity.position = new Vec3(first.dx - 1, fb.site.y, first.dz)
  fb.built = false
  fb.repairing = true
  fb.state = { buildSkip: [...PLAN.keys()].filter((i) => PLAN[i] !== first && PLAN[i] !== next) }
  fb.dwellTick = Date.now() - 5000
  fb.dwell = { [`${first.dx},${fb.site.y},${first.dz}/fence`]: 18000 }
  farmbuild(bot, ctx)
  assert.ok(fb.state.buildSkip.includes(PLAN.indexOf(first)))
  assert.equal(require('../src/behaviours/build').nextCellIdx(bot, fb, fb.state.buildSkip), PLAN.indexOf(next))
})

it('walks out of the field before placing a reachable corner fence on the bridge', async t => {
  const { BaritoneBot, goalToBaritone } = require('../src/bridge')
  const { goals: pathGoals } = require('mineflayer-pathfinder')
  const { bot, ctx, fb, goals } = fixture(t)
  fb.site = { x: -257, y: 86, z: 152, prep: [] }
  fb.built = false
  fb.repairing = true
  const corner = PLAN.find(c => c.phase === 'field' && c.kind === 'fence')
  fb.state = { buildSkip: [...PLAN.keys()].filter(i => PLAN[i] !== corner) }
  bot.registry = require('minecraft-data')('26.1.2')
  bot.blockAt = BaritoneBot.prototype.blockAt
  bot.entity.position = new Vec3(-238.5, 86, 154.5)
  require('../src/bridge/chunks').applyChunk(bot, { cx: -15, cz: 9 })
  bot.world.setBlockStateId(new Vec3(-235, 85, 156), bot.registry.blocksByName.water.defaultState)
  const target = new Vec3(-239, 86, 152)
  const outside = target.offset(-1, 0, 0)
  for (const p of [target, outside, bot.entity.position.floored()]) {
    bot.world.setBlockStateId(p.offset(0, -1, 0), bot.registry.blocksByName.dirt.defaultState)
  }
  const satisfied = g => BaritoneBot.prototype._satisfiedNow.call(bot, g)
  assert.ok(satisfied(new pathGoals.GoalPlaceBlock(target, bot.world, { range: 4 })))
  bot.equip = async () => {}
  const placed = []
  bot.placeBlock = async (ref, face) => placed.push(ref.position.plus(face))
  farmbuild(bot, ctx)
  assert.equal(goalToBaritone(goals[0], bot.entity.position), '#goto -240 86 152')
  assert.equal(satisfied(goals[0]), false)
  farmbuild(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(placed, [])
  bot.entity.position = outside.offset(0.5, 0, 0.5)
  assert.ok(satisfied(goals[0]))
  farmbuild(bot, ctx)
  farmbuild(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(placed, [target])
})
