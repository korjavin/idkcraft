'use strict'

// Bounded retirement: a castle whose missing cells were all retired read
// done/clear with progress < total and no demand (prod 2026-11-16 bot3
// 11401/11493 flat). Past the bound the menu re-queues them and the word
// names their material again, so castlefetch has demand.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')

const SITE = { x: 100, y: 64, z: 200 }
const V = 2
const LAID = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest' }
function world() {
  const set = new Map()
  for (const c of blueprint.absPlan(SITE, 0, V).cells) set.set(`${c.x},${c.y},${c.z}`, blueprint.isPlaceTarget(c.kind) ? LAID[c.kind] : 'air')
  for (const c of blueprint.decorPlan(SITE, 0, V).cells) set.set(`${c.x},${c.y},${c.z}`, { pane: 'glass_pane', fence: 'oak_fence', gate: 'oak_fence_gate' }[c.kind] || 'air')
  const cells = blueprint.absPlan(SITE, 0, V).cells.filter((c) => c.kind === 'stone' && c.y === SITE.y + 1).slice(0, 3)
  for (const c of cells) set.set(`${c.x},${c.y},${c.z}`, 'air')
  const bot = {
    chats: [], entity: { position: { x: SITE.x + 15.5, y: SITE.y, z: SITE.z + 13.5 } },
    inventory: { items: () => [] }, players: {}, pathfinder: { goal: null },
    setControlState() {}, clearControlStates() {}, chat(m) { this.chats.push(String(m)) },
    blockAt(p) {
      const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
      const k = `${x},${y},${z}`
      const name = set.has(k) ? set.get(k) : (y < SITE.y ? 'dirt' : 'air')
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  return { bot, cells }
}

describe('castle bounded retirement', () => {
  it('re-queues retired missing cells after the bound so the word owes their material', () => {
    const { bot, cells } = world()
    const now = Date.now()
    const blocked = Object.fromEntries(cells.map((c) => [`2:${c.idx}`, { tries: 8, until: 0, why: 'unreachable', retired: true, retiredAt: now }]))
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', visitedAt: now, blocked } }
    const orig = console.log
    console.log = () => {}
    try {
      assert.notEqual(castle.menuFact(bot, ctx, now), 'stone-none', 'inside the bound the holes stay retired')
      assert.ok(ctx.castle.progress.done < ctx.castle.progress.total)
      const later = now + 11 * 60 * 1000
      ctx.castle.visitedAt = later
      assert.equal(castle.menuFact(bot, ctx, later), 'stone-none', 'past the bound the word owes stone')
      assert.ok(cells.every((c) => !ctx.castle.blocked[`2:${c.idx}`].retired))
    } finally { console.log = orig }
  })
  it('a legacy entry with no stamp starts its bound now, permanent whys wait longer', () => {
    const { bot, cells } = world()
    const now = Date.now()
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: { [`2:${cells[0].idx}`]: { tries: 3, why: 'protected', retired: true } } }
    const ctx = {}
    assert.equal(castle.requeueRetired(bot, ctx, st, now), 0)
    assert.equal(st.blocked[`2:${cells[0].idx}`].retiredAt, now)
    assert.equal(castle.requeueRetired(bot, ctx, st, now + 20 * 60 * 1000), 0, 'protected: 10 min is not enough')
    assert.equal(castle.requeueRetired(bot, ctx, st, now + 61 * 60 * 1000), 1)
  })
  it('h0lo.46: a restored retirement gets gapAt; a kept- cell re-arms once per restart', () => {
    const { bot, cells } = world()
    const now = Date.now()
    const k = `2:${cells[0].idx}`
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, fleetProject: true, blocked: { [k]: { tries: 3, why: 'kept-sweet_berry_bush', retired: true } } }
    const ctx = {}
    const orig = console.log
    console.log = () => {}
    try {
      assert.equal(castle.requeueRetired(bot, ctx, st, now), 1, 're-armed on the first scan')
      assert.equal(st.blocked[k].gapAt, now, 'gap clock stamped and kept through the re-arm')
      st.blocked[k].retired = true
      assert.equal(castle.requeueRetired(bot, ctx, st, now + 2 * 60 * 1000), 0, 'only once per restart')
      assert.equal(st.blocked[k].gapAt, now)
    } finally { console.log = orig }
  })
  it('h0lo.47: a cell that re-fails unreachable after each requeue rests twice as long each time', () => {
    const { bot, cells } = world()
    const k = `2:${cells[0].idx}`
    let now = Date.now()
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: { [k]: { tries: 1, why: 'unreachable', retired: true, retiredAt: now } } }
    const ctx = {}
    const orig = console.log
    console.log = () => {}
    try {
      for (const mins of [10, 20, 40]) {
        assert.equal(castle.requeueRetired(bot, ctx, st, now + (mins - 1) * 60 * 1000), 0, `still resting before ${mins} min`)
        assert.equal(castle.requeueRetired(bot, ctx, st, now + mins * 60 * 1000 + 1), 1, `back after ${mins} min`)
        now += mins * 60 * 1000 + 1
        Object.assign(st.blocked[k], { retired: true, retiredAt: now }) // re-fails at once
      }
    } finally { console.log = orig }
  })
  it('h0lo.47: complete-castle repair with no placement for 5 min of castle step yields done', () => {
    const { bot, cells } = world()
    const now = Date.now()
    const blocked = Object.fromEntries(cells.map((c) => [`2:${c.idx}`, { tries: 1, until: 0, why: 'unreachable', retired: false }]))
    const ctx = { step: 'castle', castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', visitedAt: now, blocked } }
    const orig = console.log
    console.log = () => {}
    try {
      castle.menuFact(bot, ctx, now - 1) // first read stamps progress
      assert.notEqual(castle.menuFact(bot, ctx, now), 'done')
      assert.notEqual(castle.menuFact(bot, ctx, now + 10 * 60 * 1000), 'done', 'a long gap (fight, night) is not castle time')
      let t = now + 10 * 60 * 1000
      for (let i = 0; i < 58; i++) { t += 5000; ctx.castle.visitedAt = t; castle.menuFact(bot, ctx, t); assert.ok(!ctx.castleRepairYieldUntil, `no yield at tick ${i}`) }
      t += 5000
      ctx.castle.visitedAt = t
      assert.equal(castle.menuFact(bot, ctx, t), 'done', '5 min of castle ticks with no placement: yields')
      assert.equal(castle.menuFact(bot, ctx, t + 10 * 60 * 1000), 'done', 'and stays yielded')
      ctx.castleRepairYieldUntil = 0 // what 'castle repair' does
      assert.notEqual(castle.menuFact(bot, ctx, t + 10 * 60 * 1000 + 1), 'done')
    } finally { console.log = orig }
  })
  it('h0lo.88: a complete-castle step that ends failed:no-target yields done at once', () => {
    const { bot, cells } = world()
    const now = Date.now()
    const blocked = Object.fromEntries(cells.map((c) => [`2:${c.idx}`, { tries: 1, until: 0, why: 'unreachable', retired: false }]))
    const ctx = { step: 'castle', stepStatus: 'running', castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', visitedAt: now, blocked } }
    const orig = console.log
    console.log = () => {}
    try {
      assert.notEqual(castle.menuFact(bot, ctx, now), 'done', 'owed upkeep: castle stays pickable')
      ctx.stepStatus = 'failed:no-target'
      assert.equal(castle.menuFact(bot, ctx, now + 1000), 'done', 'stood idle: castle not re-picked')
      ctx.step = 'light'; ctx.stepStatus = 'running'
      assert.equal(castle.menuFact(bot, ctx, now + 5 * 60 * 1000), 'done', 'stays yielded: no ping-pong back')
      ctx.castle.phase = 'build'; ctx.castleRepairYieldUntil = 0; ctx.step = 'castle'; ctx.stepStatus = 'failed:no-target'
      assert.notEqual(castle.menuFact(bot, ctx, now + 6 * 60 * 1000), 'done', 'a castle under construction never yields')
    } finally { console.log = orig }
  })
  it('skipped upkeep entries (litter/fill) stay skipped past the bound; only castle repair reopens them', () => {
    const { bot } = world()
    const now = Date.now()
    const key = `2:${castle.LITTER_BAND_BASE + 5}`
    const fkey = `2:${castle.FILL_BASE + 7}`
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', blocked: { [key]: { tries: 3, why: 'unreachable', retired: true, retiredAt: now }, [fkey]: { tries: 3, why: 'unreachable', retired: true, retiredAt: now } } }
    const ctx = {}
    assert.equal(castle.requeueRetired(bot, ctx, st, now + 11 * 60 * 1000), 0)
    assert.equal(castle.requeueRetired(bot, ctx, st, now + 24 * 60 * 60 * 1000), 0)
    assert.equal(st.blocked[key].retired, true)
    const orig0 = console.log
    console.log = () => {}
    try { assert.equal(castle.reopenRepairs(bot, ctx, st, true), 0, 'the hourly tidy return keeps them skipped') } finally { console.log = orig0 }
    assert.equal(st.blocked[key].retired, true)
    const orig = console.log
    console.log = () => {}
    try {
      const u = castle.upkeepStats(bot, {}, st, now)
      assert.deepEqual(Object.keys(u), ['clutter', 'workable', 'retired', 'backoff'])
      assert.ok(u.workable <= u.clutter)
      assert.equal(castle.reopenRepairs(bot, ctx, st, false), 2, 'castle repair reopens them')
      assert.equal(st.blocked[key], undefined)
    } finally { console.log = orig }
  })
})
