'use strict'
const test = require('node:test')
const assert = require('node:assert')
const goal = require('../src/goal')
const { IDLE_RETRY_MS } = require('../src/budget')

// Prod bot5: farmbuild running, a facts word flips, light re-offered after
// failed:no-effect-bookshelf, fails again; the farm never progressed.
test('no-effect failure holds across a facts-text flip, backoff doubles on repeat', () => {
  const bot = { entity: { position: { x: 0, y: 64, z: 0 } } }
  const ctx = { goalText: 'a' }
  goal.recordOutcome(bot, ctx, {}, 'light', 'failed:no-effect-bookshelf', true, 'text-a')
  assert.strictEqual(goal.failHolds(ctx, 'light', 'text-b', bot), true, 'unrelated text change must not release')
  ctx.stepFail.light.at -= IDLE_RETRY_MS + 1
  assert.strictEqual(goal.failHolds(ctx, 'light', 'text-b', bot), false, 'released after the window')
  goal.recordOutcome(bot, ctx, {}, 'light', 'failed:no-effect-bookshelf', true, 'text-b')
  assert.strictEqual(ctx.stepFail.light.n, 2)
  ctx.stepFail.light.at -= IDLE_RETRY_MS + 1
  assert.strictEqual(goal.failHolds(ctx, 'light', 'text-c', bot), true, 'second same-reason fail holds twice as long')
})

for (const [step, source] of [['explore', 'jev-work'], ['heal', 'goal-fsm'], ['heal', 'fsm-fallback'], ['forage', 'fsm-fallback']]) {
  test(step + ' cools across fresh autonomous picks after a hostile retreat', t => {
    const bot = { entity: { position: { x: 18, y: 53, z: 19 } } }
    const ctx = { step, stepPick: { step, source } }
    const home = { step: 'gohome', source: 'survival' }
    let now = 1000000
    t.mock.method(Date, 'now', () => now)
    goal._applyChoice(bot, ctx, {}, home, step, false, 'hostiles', '')
    now += 35000
    assert.ok(goal.failHolds(ctx, step, 'new facts', bot))
    assert.ok(!goal.failHolds(ctx, 'castle', '', bot))
    now += 180000
    assert.ok(!goal.failHolds(ctx, step, '', bot))
    ctx.stepPick = { step, source }
    goal._applyChoice(bot, ctx, {}, home, step, false, 'early-dusk', '')
    assert.ok(!goal.failHolds(ctx, step, '', bot))
  })
}

test('hostile returns cool only existing autonomous farm upkeep', () => {
  const bot = { entity: { position: { x: 38, y: 62, z: 11 } } }
  const ctx = { step: 'farmbuild', stepPick: { step: 'farmbuild', source: 'fsm-fallback' }, farmBuild: { built: true, ordered: true } }
  goal._applyChoice(bot, ctx, {}, { step: 'gohome', source: 'survival' }, 'farmbuild', false, 'hostiles', '')
  assert.ok(goal.failHolds(ctx, 'farmbuild', '', bot))
  ctx.farmBuild = { ordered: true, built: false }
  assert.ok(!goal.failHolds(ctx, 'farmbuild', '', bot))
})
