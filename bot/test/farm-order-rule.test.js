const { test } = require('node:test')
const assert = require('node:assert/strict')
const goal = require('../src/goal')

// prod 2026-11-19 bot2: 'build farm' lost to the castle-rule (castle tidy) every tick
test('an ordered farm outranks the castle and fun rules', async () => {
  const chooseStep = goal.chooseStep || goal._chooseStep
  assert.equal(typeof chooseStep, 'function')
  const ctx = { farmBuild: { ordered: true } }
  const facts = { time: 'day', castle: 'ordered' }
  const c = await chooseStep(null, facts, ['castle', 'gocastle', 'farmbuild', 'explore', 'rest'], null, null, ctx)
  assert.equal(c.step, 'farmbuild')
  const b = await chooseStep(null, facts, ['castle', 'gocastle', 'farmbuild', 'explore', 'rest'], null, null, { farmBuild: { ordered: true, built: true } })
  assert.notEqual(b.source, 'order-rule')
})

// h0lo.49: prod bot5 farmbuild cannot-reach-site re-picked every 90 s by the order rule
test('a repeating owner-order failure holds 90 s, 3, 6, then 12 min', () => {
  const ctx = { farmBuild: { ordered: true } }
  const order = ctx.farmBuild
  const held = (n, ago) => {
    ctx.stepFail = { farmbuild: { status: 'failed:cannot-reach-site', ownerOrder: order, n, at: Date.now() - ago } }
    return goal.failHolds(ctx, 'farmbuild', 'x', null)
  }
  assert.equal(held(1, 80000), true)
  assert.equal(held(1, 100000), false)
  assert.equal(held(2, 100000), true)
  assert.equal(held(2, 190000), false)
  assert.equal(held(3, 350000), true)
  assert.equal(held(9, 700000), true)
  assert.equal(held(9, 730000), false, 'capped at 12 min')
})
