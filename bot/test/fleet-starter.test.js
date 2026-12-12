'use strict'
const test = require('node:test')
const assert = require('node:assert')
const blueprint = require('../src/castle')
const { starterProbe } = require('../src/fleet-starter')

const V = blueprint.BLUEPRINT_VERSION
const SITE = { x: 0, y: 65, z: 0 }
const { w, d } = blueprint.siteDimensions(0, V)

// ground(x, z) -> top solid y or null (unloaded); wet(x, z) -> water over ground
function world({ ground = () => 64, wet = () => false } = {}) {
  return {
    blockAt(p) {
      const g = ground(p.x, p.z)
      if (g == null) return null
      if (p.y <= g) return { name: 'grass_block', boundingBox: 'block' }
      if (p.y === g + 1 && wet(p.x, p.z)) return { name: 'water' }
      return { name: 'air' }
    },
  }
}
const outside = (x, z) => x < 0 || z < 0 || x >= w || z >= d

test('flat dry ground: ready on the first face, bounded reads', () => {
  const r = starterProbe(world(), SITE, 0, V)
  assert.equal(r.kind, 'ready')
  assert.equal(r.face, 'north')
  assert.ok(r.reads < 50)
})

test('mild rolling ground stays ready', () => {
  const r = starterProbe(world({ ground: (x, z) => 64 + ((x + z) & 1) }), SITE, 0, V)
  assert.equal(r.kind, 'ready')
})

test('preferred face flooded: alternate face found', () => {
  const r = starterProbe(world({ wet: (x, z) => outside(x, z) && x < w }), SITE, 0, V)
  assert.equal(r.kind, 'ready')
  assert.equal(r.face, 'east')
})

test('moat on every face: measured none', () => {
  const r = starterProbe(world({ wet: outside }), SITE, 0, V)
  assert.equal(r.kind, 'none')
})

test('unreadable apron: unknown, not none', () => {
  const r = starterProbe(world({ ground: (x, z) => (outside(x, z) ? null : 64) }), SITE, 0, V)
  assert.equal(r.kind, 'unknown')
})
