'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { nextCellIdx } = require('../src/behaviours/build')
const { prepCells } = require('../src/structure-site')

function fixture(t) {
  const members = ['A', 'B', 'C', 'D']
  for (const [k, value] of Object.entries({ BOT_FLEET: members.join(','), BOT_BODY: 'baritone', BOT_STANDALONE: '0' })) {
    const old = process.env[k]
    t.after(() => { if (old == null) delete process.env[k]; else process.env[k] = old })
    process.env[k] = value
  }
  const columns = Array.from({ length: 16 }, (_, dx) => ({ dx, dz: 0, gy: dx < 8 ? 66 : 62 }))
  const prep = prepCells(columns, 64, { needsSoil: dx => dx >= 12, omitSoil: () => false })
  const farm = { kind: 'farm', site: { x: 0, y: 64, z: 0, prep } }
  const changes = new Map()
  function blockAt(position) {
    const name = changes.get(position.toString()) || (position.x < 8 ? 'dirt' : 'air')
    return { position, name, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const pick = (username, skip, ctx, home = farm) => nextCellIdx({ username, blockAt }, home, skip, ctx)
  return { members, prep, farm, changes, pick }
}

test('fleet splits the first unfinished farm layer and retains a live walk until skipped or done', t => {
  const { pick, members, changes } = fixture(t)
  assert.deepEqual(members.map(n => pick(n)), [0, 2, 4, 6])
  changes.set('(0, 65, 0)', 'air')
  const ctx = { buildGoalIdx: 4 }
  assert.equal(pick('C', [], ctx), 4)
  assert.notEqual(pick('C', [4], ctx), 4)
  changes.set('(4, 65, 0)', 'air')
  assert.notEqual(pick('C', [], ctx), 4)
  const own = { placedByBot: new Set(['1,65,0']), buildGoalIdx: 1 }
  assert.equal(pick('A', [], own), 2)
})

test('one remaining member can finish every cut then fill in order, and assembly keeps its first index', t => {
  const { pick, prep, members } = fixture(t)
  const skip = []
  for (const dy of [1, 0, -2, -1]) {
    assert.equal(new Set(members.map(n => pick(n, skip))).size, 4)
    for (let i = 0; i < 8; i++) {
      const idx = pick('D', skip)
      assert.ok(!skip.includes(idx))
      assert.equal(prep[idx].dy, dy)
      skip.push(idx)
    }
  }
  for (const n of members) assert.equal(pick(n, skip), prep.length)
})

test('listeners, standalone bots and unrelated projects retain lay order', t => {
  const { pick, prep, farm } = fixture(t)
  assert.equal(pick('guest'), 0)
  assert.equal(pick('D', [], {}, { kind: 'project', site: farm.site, blueprint: prep }), 0)
  process.env.BOT_STANDALONE = '1'
  assert.equal(pick('D'), 0)
})
