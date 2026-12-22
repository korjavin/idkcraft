'use strict'

// idkcraft-unm6: a null tableFor resolve ("walking in") must not spend one of
// craftany's TABLE_TRIES; only a reject does. tableFor is stubbed through the
// require cache BEFORE craftany loads (it destructures the export). The stub
// mirrors tablespot.tableFor: Promise<{block,pos}|null>, rejects on no table.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const tablespot = require('../src/behaviours/tablespot')

let calls = 0
let mode = 'null'
tablespot.tableFor = () => {
  calls++
  return mode === 'null' ? Promise.resolve(null) : Promise.reject(new Error('table-unreachable'))
}
const craftany = require('../src/behaviours/craftany')

const tick = () => new Promise((r) => setImmediate(r))

function bot() {
  const itemsByName = { stone_axe: { id: 1 }, crafting_table: { id: 2 }, cobblestone: { id: 3 }, stick: { id: 4 } }
  const recipe = { delta: [{ id: 3, count: -3 }, { id: 4, count: -2 }, { id: 1, count: 1 }], result: { count: 1 }, requiresTable: true }
  return {
    username: 'B',
    entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 0 } },
    registry: { blocksByName: {}, itemsByName },
    inventory: { items: () => [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }, { name: 'crafting_table', count: 1 }] },
    recipesAll: () => [recipe],
    recipesFor: () => [recipe],
    blockAt: () => null,
    findBlocks: () => [],
    pathfinder: { setGoal() {}, isMoving: () => false },
  }
}

describe('craftany table tries (unm6)', () => {
  it('walking-in nulls never exhaust TABLE_TRIES; rejects still do', async () => {
    const b = bot()
    const ctx = {}
    for (let i = 0; i < 8; i++) {
      assert.equal(craftany(b, ctx, ['stone_axe'], 1), 'running', `tick ${i} still walking`)
      await tick()
    }
    assert.equal(calls, 8, 'tableFor asked every tick')
    mode = 'reject'
    let res = 'running'
    for (let i = 0; i < 6 && res === 'running'; i++) {
      res = craftany(b, ctx, ['stone_axe'], 1)
      await tick()
    }
    assert.deepEqual(res, { done: false, fail: 'no-table', line: 'crafting table: 0/1 ready' })
  })
})

describe('table wood is any planks mix (#planks tag)', () => {
  it('2 oak + 2 spruce planks fund a table; 3 planks or a stripped log do not', () => {
    assert.equal(craftany.tableWood({ oak_planks: 2, spruce_planks: 2, cobblestone: 64 }), true)
    assert.equal(craftany.tableWood({ oak_planks: 2, spruce_planks: 1, stripped_oak_log: 3 }), false)
    assert.equal(craftany.tableWood({ oak_planks: 4 }), true)
    assert.equal(craftany.tableWood({ birch_log: 1 }), true)
  })
})

describe('castlefetch table noPath', () => {
  const unreachable = require('../src/unreachable')
  const Vec3 = require('vec3')
  function walking(second = false) {
    const b = bot()
    const table = new Vec3(14, 56, 15)
    b.registry.itemsByName = { oak_fence_gate: { id: 1 }, crafting_table: { id: 2 }, oak_planks: { id: 3 }, stick: { id: 4 } }
    b.inventory.items = () => [{ name: 'oak_planks', count: 2 }, { name: 'stick', count: 4 }, { name: 'crafting_table', count: 1 }]
    b.recipesAll = b.recipesFor = () => [{
      delta: [{ id: 3, count: -2 }, { id: 4, count: -4 }, { id: 1, count: 1 }],
      result: { count: 1 }, requiresTable: true,
    }]
    const ctx = { step: 'castlefetch', stepStatus: 'running', work: true, castleFetch: { kind: 'gate' }, claimedTable: table }
    b.entity.position = new Vec3(17, 59, 17)
    b.blockAt = position => ({ name: 'crafting_table', position })
    b.pathfinder.setGoal = function (goal) { this.goal = goal }
    if (second) ctx.home = { table: new Vec3(24, 65, 17) }
    const craft = () => craftany(b, ctx, ['oak_fence_gate'], 1)
    assert.equal(craft(), 'running')
    assert.equal(b.pathfinder.goal.x, table.x)
    const fail = () => {
      ctx.lastPathStatus = 'noPath'
      for (let i = 0; i < unreachable.GRACE_TICKS; i++) unreachable.tick(b, ctx)
    }
    return { b, ctx, craft, fail }
  }

  it('skips the failed table once and still fails a second unreachable walk', () => {
    const { b, ctx, craft, fail } = walking(true)
    fail()
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(ctx.castleFetchDry, undefined)
    assert.equal(b.pathfinder.goal, null)
    assert.equal(craft(), 'running')
    assert.equal(b.pathfinder.goal.x, 24)
    fail()
    assert.equal(ctx.stepStatus, 'failed:unreachable')
    assert.ok(ctx.castleFetchDry.has('gate'))
  })

  it('uses the carried table when no other standing one is available', () => {
    const { b, ctx, craft, fail } = walking()
    fail()
    const before = calls
    assert.equal(craft(), 'running')
    assert.equal(calls, before + 1)
    assert.equal(b.pathfinder.goal, null)
    assert.equal(ctx.stepStatus, 'running')
  })

  for (const change of ['goal', 'fetch', 'generation', 'key']) {
    it('does not claim a replaced ' + change, () => {
      const { b, ctx, fail } = walking()
      if (change === 'goal') b.pathfinder.goal = tablespot.tableGoal(b, ctx.claimedTable)
      if (change === 'fetch') ctx.castleFetch = { kind: 'gate' }
      if (change === 'generation') ctx.stepGen = 1
      if (change === 'key') ctx.lastGoalKey = 'other'
      fail()
      assert.equal(ctx.stepStatus, 'failed:unreachable')
      assert.equal(ctx.equipTableUnreachable, undefined)
    })
  }
})
