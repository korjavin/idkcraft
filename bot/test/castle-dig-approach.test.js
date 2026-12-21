'use strict'

// Unreachable plan cells (prod 2026-11-16 bot3: torch cells 15-40 below,
// retired 'unreachable' x82, 'no castle material owed'): far() opens the
// stuck window for one dig-approach ladder before striking, and a retired
// open cell keeps its material on the castle word.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')

const SITE = { x: 100, y: 64, z: 200 }
const V = 2

describe('castle dig-approach for unreachable cells', () => {
  it('far() opens the stuck window once, then strikes', () => {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} }
    const ctx = { castle: st }
    const cell = { x: SITE.x, y: SITE.y - 20, z: SITE.z, kind: 'torch', idx: 5 }
    const bot = { entity: { position: new Vec3(SITE.x, SITE.y, SITE.z) } }
    const orig = console.log
    console.log = () => {}
    try {
      const now = Date.now()
      for (let i = 0; i <= castle.STRIKES; i++) castle.far(bot, ctx, st, cell, 4.5, now)
      assert.ok(ctx.castleFar.build && !(ctx.ownBreakUntil > now), 'outside scaffold first, own cells stay closed')
      const later = now + require('../src/reach').REACH_HOLD_MS // the access build holds first
      for (let i = 0; i <= castle.STRIKES; i++) castle.far(bot, ctx, st, cell, 4.5, later)
      assert.equal(st.blocked['2:5'], undefined, 'no strike yet')
      assert.ok(ctx.ownBreakUntil > later, 'stuck window open')
      for (let i = 0; i < castle.STRIKES; i++) castle.far(bot, ctx, st, cell, 4.5, later)
      assert.equal(st.blocked['2:5'], undefined, 'step mover next, no strike')
      assert.ok(ctx.castleFar.step, 'step mover armed')
      castle.far(bot, ctx, st, cell, 4.5, later) // no blockAt: the mover stops, the cell strikes
      assert.equal(st.blocked['2:5'].why, 'unreachable')
    } finally { console.log = orig }
  })

  it('fleet cell: a noPath verdict on its goal yields at once; a reapproach declares its wait (h0lo.34)', () => {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {}, fleetProject: true }
    const cell = { x: SITE.x, y: SITE.y + 7, z: SITE.z + 7, kind: 'stone', idx: 7 }
    const bot = { entity: { position: new Vec3(SITE.x, SITE.y, SITE.z) } }
    const orig = console.log
    console.log = () => {}
    try {
      const now = Date.now()
      const fresh = { castle: st, castleGoalIdx: 7, lastPathStatus: null }
      castle.far(bot, fresh, st, cell, 4.5, now)
      assert.equal(fresh.wait.reason, 'castle-approach', 'reapproach tick is a declared wait')
      assert.equal(st.blocked['2:7'], undefined)
      const ctx = { castle: st, castleGoalIdx: 7, lastPathStatus: 'noPath' }
      castle.far(bot, ctx, st, cell, 4.5, now)
      assert.equal(st.blocked['2:7'].why, 'unreachable', 'first noPath yields the cell')
      // h0lo.36: the cell comes back still unreachable -> build own access, not another yield.
      const again = { castle: st, castleGoalIdx: 7, lastPathStatus: 'noPath' }
      castle.far(bot, again, st, cell, 4.5, now)
      assert.equal(st.blocked['2:7'].tries, 1, 'no second yield')
      assert.ok(again.castleFar.build && again.reachBuild, 'access build armed')
      const later = now + require('../src/reach').REACH_HOLD_MS
      again.castleGoalIdx = 7
      again.lastPathStatus = 'noPath'
      castle.far(bot, again, st, cell, 4.5, later)
      assert.equal(st.blocked['2:7'].tries, 2, 'access build spent: the cell yields again (bounded)')
      assert.equal(again.reachBuild, null, 'scaffold window closed with the yield')
    } finally { console.log = orig }
  })

  it('h0lo.143: two slow Baritone failures leave time to climb to a fleet stripe', async t => {
    const old = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (old == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = old })
    const { REACH_HOLD_MS } = require('../src/reach')
    const { PLACE_REACH } = require('../src/behaviours/build')
    const now = Date.now()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    function run(kind, interval, rise = 0, offset = 4, roof = false) {
      const site = { ...SITE, x: SITE.x - 1, z: SITE.z - 1 }
      const st = { site, rot: 0, blueprintVersion: kind === 'stone' ? V : blueprint.lighthouseVersion(90), blocked: {}, fleetProject: true, phase: 'body' }
      const cell = { x: SITE.x + offset, y: SITE.y + 6, z: SITE.z + 1, kind, idx: 9 }
      const { bot, controls, dug, world } = stepBot(null, p => p.y < SITE.y || (roof && p.y === SITE.y + 3 && p.x === SITE.x && p.z === SITE.z))
      bot.entity.onGround = true
      bot.inventory.items = () => [{ name: 'oak_planks', count: 32 }, { name: 'cobblestone', count: 32 }]
      const ctx = { castle: st, step: 'castle' }
      function miss(at) {
        ctx.castleGoalIdx = cell.idx
        ctx.lastPathStatus = 'noPath'
        castle.far(bot, ctx, st, cell, PLACE_REACH, at)
      }
      miss(now - REACH_HOLD_MS) // first fleet failure yields
      miss(now) // retry arms access
      assert.equal(ctx.reachBuild.since, now)
      miss(now + interval)
      assert.ok(!controls.jump)
      bot.entity.position.y += rise
      miss(now + 2 * interval)
      assert.deepEqual(dug, [])
      assert.ok(!ctx.ownBreakUntil)
      return { bot, ctx, cell, world, controls, dug }
    }
    const slow = REACH_HOLD_MS / 2 - 1000
    assert.ok(!run('stone', slow).controls.jump)
    assert.ok(!run('red_stripe', 2000).controls.jump)
    assert.ok(!run('red_stripe', slow, 1).controls.jump)
    assert.ok(!run('red_stripe', slow, 0, 7).controls.jump)
    const covered = run('red_stripe', slow, 0, 4, true)
    assert.ok(!covered.controls.jump && !covered.ctx.castleFar.col, 'a roof keeps the original retry schedule')
    const { bot, ctx, cell, controls, world, dug } = run('red_stripe', slow)
    assert.ok(controls.jump, 'jump before a third slow verdict would outlast the hold')
    // bridge/interact.js verifies canPlace at dispatch after equipping the item.
    bot.equip = async item => { bot.heldItem = item }
    bot.placeBlock = async (ref, face, { canPlace }) => {
      if (!canPlace()) throw new Error('placement denied')
      const p = ref.position.plus(face)
      world.set([p.x, p.y, p.z].join(','), bot.heldItem.name)
    }
    ctx.lastPathStatus = null
    for (let i = 0; i < 2; i++) {
      const at = now + 2 * slow + i * 2000
      bot.entity.position.y++
      t.mock.timers.tick(150)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(world.size, i + 1)
      const far = castle.far(bot, ctx, ctx.castle, cell, PLACE_REACH, at + 1000)
      assert.equal(far, i === 0)
      if (far) castle.far(bot, ctx, ctx.castle, cell, PLACE_REACH, at + 2000)
    }
    assert.equal(ctx.reachBuild, null, 'stripe in reach after two scaffold placements')
    assert.deepEqual(dug, [])
  })

  it('h0lo.42: repeated noPath in the access hold pillars up with carried scaffold, then ends the hold when it cannot', () => {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} }
    const cell = { x: SITE.x + 1, y: SITE.y + 10, z: SITE.z, kind: 'stone', idx: 9 }
    const { bot } = stepBot()
    let scaffold = 32
    bot.inventory.items = () => scaffold ? [{ name: 'cobblestone', count: scaffold, type: 1 }] : []
    const ctx = { castle: st, reachBuild: null }
    const orig = console.log
    const lines = []
    console.log = (m) => lines.push(String(m))
    try {
      const now = Date.now()
      ctx.castleFar = { idx: 9, dist: 10, minDist: 10, n: 0, build: true }
      require('../src/reach').arm(ctx, cell, now)
      for (let i = 0; i < 2; i++) { ctx.lastPathStatus = 'noPath'; castle.far(bot, ctx, st, cell, 4.5, now) }
      assert.ok(!ctx.castleFar.pillar, 'two noPath still hold')
      ctx.lastPathStatus = 'noPath'
      assert.equal(castle.far(bot, ctx, st, cell, 4.5, now), true)
      assert.ok(ctx.castleFar.pillar && ctx.recovery === ctx.castleFar.pillar, 'own pillar armed on the third noPath')
      assert.match(lines.filter((l) => l.startsWith('approach ')).pop(), /action=access-pillar/)
      // Out of scaffold: the pillar fails, the hold ends early (no 45 s wait), the ladder advances.
      scaffold = 0
      castle.far(bot, ctx, st, cell, 4.5, now)
      assert.equal(ctx.recovery, null)
      assert.ok(ctx.castleFar.pillarFail && !ctx.castleFar.pillar)
      assert.ok(lines.some((l) => l.startsWith('castle access hold end')), lines.join('\n'))
      assert.ok(ctx.castleFar.dig, 'dig-approach next, well inside the hold window')
      ctx.lastPathStatus = 'success'
      castle.far(bot, ctx, st, cell, 4.5, now)
      assert.ok(!ctx.castleFar.step, 'spent hold stays closed: the dig ladder keeps its own retries')
    } finally { console.log = orig }
  })

  it('h0lo.81: a roof of own upper courses over the stand walks to an open column, then pillars there', () => {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} }
    const cell = { x: SITE.x + 1, y: SITE.y + 10, z: SITE.z, kind: 'stone', idx: 9 }
    // Tower overhang: a roof slab 5 up over the bot's and the -x/-z columns.
    const roof = (p) => p.y === SITE.y + 5 && p.x <= SITE.x && p.z <= SITE.z + 1
    const { bot, goals } = stepBot(null, (p) => p.y < SITE.y || roof(p))
    bot.inventory.items = () => [{ name: 'cobblestone', count: 32, type: 1 }]
    const ctx = { castle: st, reachBuild: null }
    const orig = console.log
    const lines = []
    console.log = (m) => lines.push(String(m))
    try {
      const now = Date.now()
      ctx.castleFar = { idx: 9, dist: 10, minDist: 10, n: 0, build: true }
      require('../src/reach').arm(ctx, cell, now)
      for (let i = 0; i < 3; i++) { ctx.lastPathStatus = 'noPath'; castle.far(bot, ctx, st, cell, 4.5, now) }
      assert.ok(!ctx.castleFar.pillar, 'no pillar under the roof')
      const g = goals.pop()
      assert.ok(g && !roof({ x: g.x, y: SITE.y + 5, z: g.z }) && !(g.x === cell.x && g.z === cell.z), `open column goal ${JSON.stringify(g)}`)
      assert.ok(lines.some((l) => l.startsWith('castle access column')), lines.join('\n'))
      bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
      ctx.lastPathStatus = 'success' // the walk itself succeeded: the column maneuver still pillars
      castle.far(bot, ctx, st, cell, 4.5, now)
      assert.ok(ctx.castleFar.pillar && ctx.recovery === ctx.castleFar.pillar, 'pillar armed on the open column')
    } finally { console.log = orig }
  })

  function roofRun(roofed, onTick) {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} }
    const cell = { x: SITE.x + 1, y: SITE.y + 10, z: SITE.z, kind: 'stone', idx: 9 }
    const roof = (p) => roofed && p.y === SITE.y + 5 && p.x <= SITE.x && p.z <= SITE.z + 1
    const sb = stepBot(null, (p) => p.y < SITE.y || roof(p))
    sb.bot.inventory.items = () => [{ name: 'cobblestone', count: 32, type: 1 }]
    const ctx = { castle: st, reachBuild: null }
    const lines = []
    const orig = console.log
    console.log = (m) => lines.push(String(m))
    let ticks = 0
    try {
      const now = Date.now()
      ctx.castleFar = { idx: 9, dist: 10, minDist: 10, n: 0, build: true }
      require('../src/reach').arm(ctx, cell, now)
      for (; ticks < 200 && !lines.some((l) => l.startsWith('castle access hold end')); ticks++) {
        ctx.lastPathStatus = 'noPath'
        castle.far(sb.bot, ctx, st, cell, 4.5, now)
        if (onTick) onTick(sb, ctx)
      }
    } finally { console.log = orig }
    return { lines, ticks, ctx }
  }

  it('h0lo.81: unreached columns count toward the cap: at most 4 columns, then the old hold end', () => {
    let walking = 0
    const { lines, ctx } = roofRun(true, (_, c) => { if (c.castleFar.col) walking++ }) // the bot never moves: every column times out
    assert.equal(lines.filter((l) => l.startsWith('castle access column')).length, 4)
    assert.ok(walking <= 4 * 16, `column search bounded at 4 x COL_TICKS, ${walking} ticks`)
    assert.ok(ctx.castleFar.pillarFail, 'old path: the pillar fails and the hold ends')
  })

  it('h0lo.81: head-blocked pillars switch column at most 4 times, then the old hold end', () => {
    const recover = require('../src/behaviours/recover')
    const real = recover.pillarUpRun
    let calls = 0
    recover.pillarUpRun = () => { calls++; return 'failed:head-blocked' } // a lip the column scan cannot see
    try {
      const { lines, ctx } = roofRun(false, ({ bot, goals }) => {
        const g = goals[goals.length - 1]
        if (g) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5) // arrive at once
      })
      assert.equal(calls, 5, 'four switches, the fifth head-blocked ends the hold')
      assert.equal(lines.filter((l) => l.startsWith('castle access column')).length, 3, 'own column + 3 switched-to = 4 bad')
      assert.equal(ctx.castleFar.pillarFail, 'failed:head-blocked')
    } finally { recover.pillarUpRun = real }
  })

  it('prep cut reached but out of reach: logs approach, escalates to the dig-approach (never an access build: own scaffold in the site is a new cut) (bot2 2026-11-18)', () => {
    const st = { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {}, phase: 'prep' }
    const ctx = { castle: st }
    const cell = { x: SITE.x + 14, y: SITE.y, z: SITE.z, kind: 'air', prep: 'cut', idx: 1000001 }
    // The body steps back and forth one block, never closer.
    const bot = { entity: { position: new Vec3(SITE.x, SITE.y, SITE.z) } }
    const lines = []
    const orig = console.log
    console.log = (m) => lines.push(String(m))
    try {
      const now = Date.now()
      for (let i = 0; i < castle.STRIKES; i++) {
        bot.entity.position = new Vec3(SITE.x + (i % 2), SITE.y, SITE.z)
        castle.far(bot, ctx, st, cell, 4.5, now)
      }
      const ap = lines.filter((l) => l.startsWith('approach '))
      assert.match(ap[0], /^approach target=114,64,200 stand=\S+ path=\S+ inReach=false dist=\S+ -> action=reapproach#1$/)
      assert.match(ap[ap.length - 1], /action=dig-approach$/, ap.join('\n'))
      assert.ok(ctx.castleFar.dig && !ctx.castleFar.build, 'dig ladder armed, no access build in prep')
    } finally { console.log = orig }
  })

  // World: stone below y=64 except a lava pocket where asked, air above.
  function stepBot(lava, solidAt) {
    const goals = []
    const controls = {}
    const dug = []
    const world = new Map()
    const bot = {
      entity: { position: new Vec3(SITE.x + 0.5, SITE.y, SITE.z + 0.5) },
      inventory: { items: () => [] },
      pathfinder: { setGoal(g) { goals.push(g) }, goal: null },
      blockAt(p) {
        const k = `${p.x},${p.y},${p.z}`
        const name = world.get(k) || (lava && lava(p) ? 'lava' : (solidAt ? solidAt(p) : p.y < SITE.y) ? 'stone' : 'air')
        return { name, position: new Vec3(p.x, p.y, p.z), boundingBox: name === 'stone' || name === 'cobblestone' ? 'block' : 'empty', hardness: 1.5 }
      },
      async dig(b) { dug.push(b.position); world.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air') },
      async equip() {},
      setControlState(k, v) { controls[k] = v },
      lookAt() {},
    }
    return { bot, goals, dug, controls, world }
  }

  it('step mover digs a staircase down through the ladder, one leg at a time', async () => {
    // Walled in to the head (prod 28e156b1: stop=refused:below-feet): only the own column is open.
    const { bot, goals, dug, controls } = stepBot(null, (p) => p.y < SITE.y || (p.y < SITE.y + 2 && !(p.x === SITE.x && p.z === SITE.z)))
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    const target = { x: SITE.x + 10, y: SITE.y - 20, z: SITE.z }
    const s = { legs: 0, wait: 0, w: null, digging: false, err: false }
    let r
    for (let i = 0; i < 8 && !s.w; i++) { r = castle.stepMove(bot, ctx, target, s); await new Promise((res) => setImmediate(res)) }
    assert.equal(r, 'running')
    // Diagonal-down stair: ahead-below and its headroom dug (below-feet passes), never the own column.
    assert.deepEqual(dug.map((p) => [p.x, p.y, p.z]).sort(), [[SITE.x + 1, SITE.y - 1, SITE.z], [SITE.x + 1, SITE.y, SITE.z], [SITE.x + 1, SITE.y + 1, SITE.z]].sort())
    assert.deepEqual(s.w, { x: SITE.x + 1, y: SITE.y - 1, z: SITE.z })
    castle.stepMove(bot, ctx, target, s)
    assert.equal(goals.length, 0, 'no pathfinder leg')
    assert.equal(controls.forward, true, 'direct walk into the stair')
    for (let i = 0; i < 6; i++) castle.stepMove(bot, ctx, target, s)
    assert.equal(castle.stepMove(bot, ctx, target, s), 'stall', 'a leg that never lands times out in ticks')
    assert.equal(controls.forward, false)
  })

  it('step mover refuses a stair over a deep drop', async () => {
    const { bot } = stepBot(null, (p) => p.y < SITE.y - 10)
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    assert.equal(castle.stepMove(bot, ctx, { x: SITE.x + 10, y: SITE.y - 20, z: SITE.z }, { legs: 0, wait: 0, w: null }), 'fall')
  })

  it('a straight rise pillars through the recover prim', () => {
    const { bot } = stepBot()
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    const s = { legs: 0, wait: 0, w: null }
    const target = { x: SITE.x, y: SITE.y + 20, z: SITE.z }
    assert.equal(castle.stepMove(bot, ctx, target, s), 'running')
    assert.ok(s.rec, 'pillar leg armed')
    // No scaffold in the pack: the prim fails at once instead of hanging.
    assert.equal(castle.stepMove(bot, ctx, target, s), 'stall:no-scaffold')
    assert.equal(ctx.recovery, null)
  })

  it('step mover refuses lava next to the line', () => {
    const { bot } = stepBot((p) => p.x === SITE.x + 2 && p.y === SITE.y - 1)
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    const r = castle.stepMove(bot, ctx, { x: SITE.x + 10, y: SITE.y - 20, z: SITE.z }, { legs: 0, wait: 0, w: null })
    assert.equal(r, 'lava')
  })

  // Moat (prod bot3: stop=fluid 21x): water ahead is bridged with fill, or swum with none.
  function moatBot(items) {
    const moat = (p) => p.x === SITE.x + 1 && p.y === SITE.y - 1
    const h = stepBot(null, (p) => p.y < SITE.y && !moat(p))
    const base = h.bot.blockAt
    const placed = []
    h.bot.blockAt = (p) => moat(p) && !placed.length ? { name: 'water', position: new Vec3(p.x, p.y, p.z), boundingBox: 'empty' } : base(p)
    h.bot.inventory.items = () => items
    h.bot.placeBlock = async (ref, face) => { placed.push(ref.position.plus(face)) }
    return { ...h, placed }
  }
  it('step mover bridges a water floor with a fill block', async () => {
    const { bot, placed } = moatBot([{ name: 'cobblestone', count: 32 }])
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    const target = { x: SITE.x + 10, y: SITE.y, z: SITE.z }
    const s = { legs: 0, wait: 0, w: null }
    const orig = console.log
    console.log = () => {}
    try {
      assert.equal(castle.stepMove(bot, ctx, target, s), 'running')
      await new Promise((res) => setImmediate(res))
      assert.deepEqual(placed.map((p) => [p.x, p.y, p.z]), [[SITE.x + 1, SITE.y - 1, SITE.z]])
      assert.equal(castle.stepMove(bot, ctx, target, s), 'running')
      assert.deepEqual(s.w, { x: SITE.x + 1, y: SITE.y, z: SITE.z }, 'walks onto the bridge')
    } finally { console.log = orig }
  })
  it('step mover swims a water floor with nothing to bridge', () => {
    const { bot, placed } = moatBot([])
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, blocked: {} } }
    const s = { legs: 0, wait: 0, w: null }
    assert.equal(castle.stepMove(bot, ctx, { x: SITE.x + 10, y: SITE.y, z: SITE.z }, s), 'running')
    assert.equal(placed.length, 0)
    assert.deepEqual(s.w, { x: SITE.x + 1, y: SITE.y, z: SITE.z })
  })

  it('stale retired open cells requeue and word their material', () => {
    const plan = blueprint.absPlan(SITE, 0, V)
    const torches = plan.cells.filter((c) => c.kind === 'torch')
    assert.ok(torches.length > 0)
    const open = new Set(torches.map((c) => `${c.x},${c.y},${c.z}`))
    const LAID = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', chest: 'chest' }
    const bot = {
      entity: { position: { x: SITE.x + 5.5, y: SITE.y, z: SITE.z + 5.5 } },
      inventory: { items: () => [] }, players: {}, pathfinder: { goal: null }, chat() {},
      blockAt(p) {
        const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
        const k = `${x},${y},${z}`
        const c = plan.at.get(k)
        let name = 'air'
        if (!c) name = y < SITE.y ? 'dirt' : 'air'
        else if (!open.has(k) && blueprint.isPlaceTarget(c.kind)) name = LAID[c.kind] || 'cobblestone'
        return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' }
      },
    }
    const now = Date.now()
    // Retired past RETIRE_MS: the built castle's requeue re-arms them.
    const blocked = Object.fromEntries(torches.map((c) => [`2:${c.idx}`, { tries: 6, until: 0, why: 'unreachable', retired: true, retiredAt: now - 11 * 60 * 1000 }]))
    const ctx = { castle: { site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'body', blocked } }
    const orig = console.log
    console.log = () => {}
    try {
      castle.menuFact(bot, ctx, now)
      assert.equal(ctx.castleWord && ctx.castleWord.kind, 'torch')
    } finally { console.log = orig }
  })
})

it('completed fleet retries yield without arming a scaffold or own-break window', () => {
  const st = { site: SITE, rot: 0, blueprintVersion: V, blocked: {}, fleetProject: true, phase: 'complete' }
  const cell = { x: SITE.x, y: SITE.y + 10, z: SITE.z, kind: 'stone', idx: 7 }
  const bot = { entity: { position: new Vec3(SITE.x, SITE.y, SITE.z) } }
  for (let i = 1; i <= 2; i++) {
    const ctx = { castle: st, castleGoalIdx: 7, lastPathStatus: 'noPath' }
    castle.far(bot, ctx, st, cell, 4.5, Date.now())
    assert.equal(st.blocked['2:7'].tries, i)
    assert.ok(!ctx.ownBreakUntil && !ctx.reachBuild)
  }
})
