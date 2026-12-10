'use strict'
// h0lo.9: tier-3 bounded rows (scout, stock-ahead) are offered only when every
// project row went flat this episode, stay capped at the site, and rank first then.
const test = require('node:test')
const assert = require('node:assert')
const { goalOptions } = require('../src/goal-options')
const { goalUnlock, SCOUT_RADIUS } = require('../src/goal-unlock')
const { fallbackRank } = require('../src/task')

function state() {
  const now = Date.now()
  const ctx = {
    castle: { site: { x: 0, y: 64, z: 0 }, phase: 'walls' },
    castleWord: { kind: 'planks', left: 40 },
    resources: { items: new Map() },
    stepFail: { castlefetch: { at: now, status: 'failed:castlefetch-no-planks', text: 'x', kinds: { planks: { at: now } } } },
    goal: { id: 'g', generation: 1 },
    task: { castle: { wd: { history: [] } } },
  }
  const bot = { inventory: { items: () => [], emptySlotCount: () => 30 }, entity: { position: { x: 10, y: 64, z: 10 } }, time: { timeOfDay: 2000 } }
  return { bot, ctx }
}
const ids = (bot, ctx, skips = []) => goalOptions(bot, ctx, 'castle', skips).map((o) => o.id)

test('a live project row keeps tier 3 off the table', () => {
  const { bot, ctx } = state()
  const skips = []
  const got = ids(bot, ctx, skips)
  assert.ok(got.includes('acquire-oak_planks'), `${got}`)
  assert.ok(!got.includes('scout') && !got.includes('stock-ahead'), `${got}`)
  assert.ok(skips.some((s) => s.id === 'tier3' && /project row feasible/.test(s.why)))
})

test('every project row flat: scout is offered, capped, and ranks first', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 3, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  const opts = goalOptions(bot, ctx, 'castle', [])
  const scout = opts.find((o) => o.id === 'scout')
  assert.ok(scout, `${opts.map((o) => o.id)}`)
  assert.deepStrictEqual(scout.unlock, { scout: SCOUT_RADIUS })
  assert.ok(!opts.some((o) => /^house-|explore-far/.test(o.id)), 'no house or far explore at the fleet castle')
  assert.strictEqual(fallbackRank('castle', opts, ctx.task.castle.wd.history, 'rest', new Set(['castlefetch'])).id, 'scout')
})

test('flat rows from an earlier episode do not open tier 3', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 0, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  assert.ok(!ids(bot, ctx).includes('scout'))
})

test('after dusk no trip is offered', () => {
  const { bot, ctx } = state()
  ctx.task.castle.wd = { rounds: 3, history: [{ choice: 'acquire-oak_bark', outcome: 'flat' }, { choice: 'castlefetch', outcome: 'flat' }, { choice: 'gather', outcome: 'flat' }] }
  bot.time.timeOfDay = 13000
  assert.ok(!ids(bot, ctx).includes('scout'))
})

test('the scout unlock is a cap that never exceeds the trip bound', () => {
  const now = Date.now()
  const ctx = { goal: { id: 'g', generation: 1, commit: { goalId: 'g', generation: 1, until: now + 1000, unlock: { scout: 500 } } } }
  assert.strictEqual(goalUnlock(ctx, 'scout', now), SCOUT_RADIUS)
  assert.strictEqual(goalUnlock(ctx, 'radius', now), null, 'scout lends no far radius')
})
