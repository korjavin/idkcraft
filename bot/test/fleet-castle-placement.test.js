'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const fleet = require('../src/fleet-castle')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')

const st = { site: { x: 0, y: 64, z: 0 }, rot: 0, blueprintVersion: 3, phase: 'body', fleetProject: 1 }
const cells = blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells
const key = c => `${c.x},${c.y},${c.z}`

test('two placements race the equip await; only the winning stone or plank variant is spent', async t => {
  t.mock.method(fleet, 'isCurrent', () => true) // disk generation checked in the four-listener test
  for (const [kind, a, b] of [['stone', 'cobblestone', 'andesite'], ['planks', 'oak_planks', 'birch_planks']]) {
    const c = cells.find(c => c.kind === kind && !cells.some(o =>
      o.x === c.x && o.y === c.y - 1 && o.z === c.z && blueprint.isPlaceTarget(o.kind)))
    assert.ok(c)
    let target = 'air'
    function body(name, equip) {
      const item = { name, count: 8 }
      const state = { ...st, blocked: {} }
      const ctx = { castle: state, castleGoalIdx: c.idx }
      const bot = {
        entity: { position: new Vec3(c.x + 1.5, c.y, c.z + 0.5) }, players: {},
        pathfinder: { isMoving: () => false, goal: null },
        blockAt(pos) {
          const name = key(pos) === key(c) ? target : pos.y < c.y ? 'dirt' : 'air'
          return { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block' }
        },
        equip,
        async placeBlock(ref, face) {
          assert.equal(key(ref.position.plus(face)), key(c))
          assert.equal(target, 'air')
          target = name
          item.count--
        },
      }
      return { bot, ctx, state, item, place: () => castle.placeCell(bot, ctx, state, c, item, Date.now()) }
    }
    let finishEquip
    const slow = body(a, () => new Promise(resolve => { finishEquip = resolve }))
    const fast = body(b, async () => {})
    slow.place()
    assert.ok(finishEquip)
    fast.place()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(target, b)
    finishEquip()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(slow.item.count, 8)
    assert.equal(fast.item.count, 7)
    assert.equal(slow.ctx.castleFails, undefined)
    assert.deepEqual(slow.state.blocked, {})
    assert.equal(castle.done(slow.bot, c), true)

    target = 'air'
    slow.place()
    slow.ctx.castle = null // forget while the new equip is pending
    finishEquip()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(target, 'air')
    assert.equal(slow.item.count, 8)
  }
})

test('fleet choices use a single supported layer, skip occupants and allow one spare item to fund any choice', () => {
  const world = new Map()
  const bot = {
    players: {}, inventory: { items: () => [{ name: 'andesite', count: castle.reserveOf('stone') + 1 }] },
    blockAt(pos) {
      const name = world.has(key(pos)) ? world.get(key(pos)) : pos.y < st.site.y ? 'dirt' : 'air'
      return name && { name, position: pos, boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  const choices = () => castle.castleBuilderCells(bot, {}, st, 0).cells
  const first = choices()
  assert.equal(first.length, 12)
  assert.deepEqual(new Set(first.map(c => c.y)), new Set([st.site.y]))
  for (const c of first) assert.equal(c.kind, 'stone')
  world.set(key(first[0]), 'diorite') // already acceptable
  world.set(key(first[1]), 'barrel') // player's block
  world.set(key(first[2]), null) // unloaded
  bot.players.Peer = { entity: { position: first[3] } }
  const next = choices()
  for (const c of first.slice(0, 4)) assert.ok(!next.includes(c))
  assert.equal(next.length, 12, 'blocked candidates leave room for other useful cells')
})

test('private retries cannot complete a fleet castle and a refilled moat loses its observed progress', () => {
  let moat = 'air'
  const bot = { blockAt: p => ({ name: p.y < st.site.y ? moat : 'air' }), chat() {} }
  const stone = cells.find(c => c.kind === 'stone')
  const dig = cells.find(c => c.kind === 'dig')
  const state = { ...st, blocked: { [`3:${stone.idx}`]: { retired: true } } }
  assert.equal(castle.builtOut(bot, state, [stone], new Set([stone.idx])), false)
  // h0lo.45: first retired past the gap window, the last cell is a gap, not a hold.
  const e = state.blocked[`3:${stone.idx}`]
  e.gapAt = Date.now() - 5 * 60 * 1000
  assert.equal(castle.builtOut(bot, state, [stone]), false, 'freshly retired still holds')
  e.gapAt = Date.now() - 11 * 60 * 1000
  assert.equal(castle.builtOut(bot, state, [stone]), true, 'retired 10+ min: complete with a gap')
  e.retired = false // requeueRetired rearms it; the gap clock (and the laid grace) keep running
  assert.equal(castle.builtOut(bot, state, [stone]), true, 'a requeued gap still reads built')
  delete e.gapAt
  e.retired = true
  const ctx = {}
  castle.progress(bot, state, [dig], ctx)
  assert.equal(state.progress.done, 1)
  moat = 'dirt'
  castle.progress(bot, state, [dig], ctx)
  assert.equal(state.progress.done, 0)
})
