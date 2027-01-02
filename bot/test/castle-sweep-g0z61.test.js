'use strict'

// idkcraft-g0z.61: the post-complete sweep covers the site box + a 16-block
// apron and clears bot scaffolding by shape, whoever placed it (owner Q1
// 2026-10-18): a lone 1-wide dirt/cobble/stone pillar or bridge. Plan
// cells, laid decor, beds, chests and doors are never litter; a player
// within 8 of a cell holds it without a strike.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')

const SITE = { x: 100, y: 64, z: 200 }
const V = 3
const st3 = (extra) => ({ site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', blocked: {}, ...extra })
const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
const { w, d } = blueprint.siteDimensions(0, V)
const R = blueprint.CASTLE_APRON

// Same fake-bot surface as test/castle-g0z44.test.js:32 worldBot (mineflayer
// bot.blockAt -> Block {name, position, boundingBox}, prismarine-block
// boundingBox 'empty'|'block'); dirt below the site floor, air above.
function worldBot(cells, opts = {}) {
  const bot = {
    entity: { position: { x: SITE.x + 15.5, y: SITE.y, z: SITE.z + 13.5 }, onGround: true },
    inventory: { items: () => [] },
    players: opts.players || {},
    pathfinder: { goal: null, setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    setControlState() {},
    clearControlStates() {},
    chat() {},
    blockAt(p) {
      const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
      const k = key(x, y, z)
      const name = cells.has(k) ? cells.get(k) : (y < SITE.y ? 'dirt' : 'air')
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
  return bot
}
const LAID = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest', stairs: 'cobblestone_stairs' }
function painted(v = V) {
  const cells = new Map()
  for (const c of blueprint.absPlan(SITE, 0, v).cells) {
    cells.set(key(c.x, c.y, c.z), blueprint.isPlaceTarget(c.kind) ? LAID[c.kind] : 'air')
  }
  for (const c of blueprint.decorPlan(SITE, 0, v).cells) {
    cells.set(key(c.x, c.y, c.z), c.kind === 'pane' ? 'glass_pane' : c.kind === 'fence' ? 'oak_fence' : 'white_wall_banner')
  }
  return cells
}
// One full sliced pass (band + every x-strip).
function pass(bot, ctx, now = Date.now()) {
  let list = []
  for (let i = 0; i <= w + 2 * R + 1; i++) list = castle.litterTargets(bot, ctx, ctx.castle, now)
  return list
}
const has = (list, x, y, z) => list.some((c) => c.x === x && c.y === y && c.z === z)

describe('g0z.61 apron region', () => {
  it('dx -16 listed, dx -17 not; dx 5 dy 9 inside the box; dy -4 only by shape', () => {
    const cells = painted()
    const zc = SITE.z + 13
    cells.set(key(SITE.x - 16, SITE.y, zc), 'dirt') // lone 1-high post on the ground, the apron edge
    cells.set(key(SITE.x - 17, SITE.y, zc + 3), 'dirt') // one further out
    const inBox = { x: SITE.x + 5, y: SITE.y + 9, z: SITE.z + 12 }
    assert.equal(blueprint.absPlan(SITE, 0, V).at.has(key(inBox.x, inBox.y, inBox.z)), false, 'off-plan cell')
    cells.set(key(inBox.x, inBox.y, inBox.z), 'cobblestone') // a tower top inside the box
    // dy -4: own dirt in solid ground stays; a dirt column in a dug pocket goes.
    const own = { x: SITE.x - 5, y: SITE.y - 4, z: zc }
    const lone = { x: SITE.x - 10, y: SITE.y - 4, z: zc }
    // A dirt post at the bottom of an open 3x3 pit (dy -4..-1 dug around and above it).
    for (let y = lone.y; y < SITE.y; y++) {
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz || y > lone.y) cells.set(key(lone.x + dx, y, lone.z + dz), 'air')
    }
    const bot = worldBot(cells)
    const ctx = { castle: st3(), placedByBot: new Set([key(own.x, own.y, own.z)]) }
    const list = pass(bot, ctx)
    assert.ok(has(list, SITE.x - 16, SITE.y, zc), 'dx -16')
    assert.ok(!has(list, SITE.x - 17, SITE.y, zc + 3), 'dx -17')
    assert.ok(has(list, inBox.x, inBox.y, inBox.z), 'dx 5 dy 9 in the box')
    assert.ok(!has(list, own.x, own.y, own.z), 'own dirt below the floor: shape only')
    assert.ok(has(list, lone.x, lone.y, lone.z), 'dy -4 lone column')
    assert.ok(!has(list, SITE.x - 3, SITE.y - 1, zc), 'natural ground never')
  })
  it('the first call is the band (slice 0); a pass ends after w + 2R strips', () => {
    const cells = painted()
    cells.set(key(SITE.x - 1, SITE.y, SITE.z + 13), 'dirt')
    cells.set(key(SITE.x - 10, SITE.y, SITE.z + 13), 'dirt')
    const bot = worldBot(cells)
    const ctx = { castle: st3() }
    const first = castle.litterTargets(bot, ctx, ctx.castle, 1000)
    assert.ok(has(first, SITE.x - 1, SITE.y, SITE.z + 13), 'band cell at once')
    assert.ok(!has(first, SITE.x - 10, SITE.y, SITE.z + 13), 'strip not yet')
    const all = pass(bot, ctx, 1000)
    assert.ok(has(all, SITE.x - 10, SITE.y, SITE.z + 13))
    assert.equal(new Set(all.map((c) => c.idx)).size, all.length, 'no slice duplicates the band')
    cells.set(key(SITE.x - 10, SITE.y, SITE.z + 13), 'air')
    assert.ok(!has(castle.litterTargets(bot, ctx, ctx.castle, 2000), SITE.x - 10, SITE.y, SITE.z + 13), 'dug drops at read time')
  })
})

describe('g0z.61 scaffoldShape', () => {
  const at = (cells, x, y, z) => worldBot(cells).blockAt({ x, y, z })
  const ctx = { castle: st3() }
  const X = SITE.x - 8; const Z = SITE.z + 5; const Y = SITE.y
  it('true for a lone dirt column cell and a 1-wide cobble bridge cell over air', () => {
    const cells = painted()
    cells.set(key(X, Y, Z), 'dirt'); cells.set(key(X, Y + 1, Z), 'dirt'); cells.set(key(X, Y + 2, Z), 'dirt')
    const bot = worldBot(cells)
    assert.equal(castle.scaffoldShape(bot, ctx, at(cells, X, Y + 1, Z)), true, 'mid column')
    assert.equal(castle.scaffoldShape(bot, ctx, at(cells, X, Y, Z)), true, 'column foot')
    const b = new Map(painted())
    for (let i = 0; i < 5; i++) b.set(key(X + i, Y + 3, Z - 4), 'cobblestone')
    const bb = worldBot(b)
    assert.equal(castle.scaffoldShape(bb, ctx, at(b, X, Y + 3, Z - 4)), true, 'bridge end')
    // At most one neighbour (revmux 01): the middle waits for the ends.
    assert.equal(castle.scaffoldShape(bb, ctx, at(b, X + 2, Y + 3, Z - 4)), false, 'bridge middle (2 neighbours)')
    b.set(key(X, Y + 3, Z - 4), 'air')
    assert.equal(castle.scaffoldShape(bb, ctx, at(b, X + 1, Y + 3, Z - 4)), true, 'the next cell is an end once the end is dug')
  })
  it('false for the block over a doorway in a 1-thick player wall (revmux 01)', () => {
    const cells = painted()
    for (let i = 0; i < 3; i++) for (let h = 0; h < 3; h++) cells.set(key(X + i, Y + h, Z), 'cobblestone')
    cells.set(key(X + 1, Y, Z), 'air'); cells.set(key(X + 1, Y + 1, Z), 'air') // a 1x2 doorway
    const bot = worldBot(cells)
    assert.equal(castle.scaffoldShape(bot, ctx, at(cells, X + 1, Y + 2, Z)), false, 'lintel')
    const list = pass(bot, { castle: st3() })
    assert.ok(!list.some((c) => c.z === Z && c.x >= X && c.x <= X + 2 && c.y >= Y && c.y <= Y + 2), 'no wall cell listed')
  })
  it('scaffold in a dug moat cell (plan dig) is litter, ground in a plan place cell never', () => {
    const cells = painted()
    const dig = blueprint.absPlan(SITE, 0, V).cells.find((c) => c.kind === 'dig' && c.dy === -1)
    cells.set(key(dig.x, dig.y, dig.z), 'cobblestone') // a walker's bridge in the moat
    const list = pass(worldBot(cells), { castle: st3() })
    assert.ok(has(list, dig.x, dig.y, dig.z), 'moat fill listed')
    assert.equal(list.length, 1, 'nothing else')
  })
  it('qxql.23 revalidates grass only in planned moat cells and keeps the existing guards', () => {
    const cells = painted()
    const dig = blueprint.absPlan(SITE, 0, V).cells.find((c) => c.kind === 'dig' && c.dy === -2)
    const k = key(dig.x, dig.y, dig.z)
    const off = key(SITE.x - 8, SITE.y, SITE.z + 5)
    cells.set(off, 'grass_block')
    cells.set(k, 'dirt')
    const bot = worldBot(cells)
    const ctx = { castle: st3() }
    let list = pass(bot, ctx, 1000)
    const target = list.find((c) => key(c.x, c.y, c.z) === k)
    assert.ok(target)
    cells.set(k, 'grass_block')
    list = castle.litterTargets(bot, ctx, ctx.castle, 2000)
    assert.ok(has(list, dig.x, dig.y, dig.z), 'dirt-to-grass remains eligible on revalidation')
    assert.ok(!list.some((c) => key(c.x, c.y, c.z) === off), 'off-plan grass stays')
    bot.players.owner = { entity: { position: { x: dig.x, y: dig.y, z: dig.z } } }
    assert.equal(castle.nextLitter(ctx.castle, list, 2000, bot), null)
    assert.deepEqual(ctx.castle.blocked, {}, 'player deferral adds no strike')
    delete bot.players.owner
    const blockedKey = `3:${target.idx}`
    ctx.castle.blocked[blockedKey] = { tries: castle.LITTER_MAX_TRIES, retired: true, why: 'dig-refused' }
    const restarted = { castle: st3({ blocked: ctx.castle.blocked }) }
    assert.equal(castle.nextLitter(restarted.castle, pass(bot, restarted, 3000), 3000, bot), null)
    assert.equal(restarted.castle.blocked[blockedKey].retired, true)
    for (const name of ['red_bed', 'chest', 'cobblestone_stairs']) {
      cells.set(k, name)
      assert.ok(!has(castle.litterTargets(bot, ctx, ctx.castle, 4000), dig.x, dig.y, dig.z), name)
    }
    cells.set(k, 'grass_block')
    const raw = bot.blockAt
    bot.blockAt = (p) => key(p.x, p.y, p.z) === k ? null : raw(p)
    assert.ok(!has(castle.litterTargets(bot, ctx, ctx.castle, 5000), dig.x, dig.y, dig.z), 'unloaded is not selected')
  })
  it('false for grass with 4 solid neighbours, a 2-wide wall, a plan cell, laid decor, a bed', () => {
    const cells = painted()
    assert.equal(castle.scaffoldShape(worldBot(cells), ctx, { name: 'grass_block', position: new Vec3(X, Y - 1, Z) }), false, 'grass')
    assert.equal(castle.scaffoldShape(worldBot(cells), ctx, at(cells, X, Y - 1, Z)), false, 'buried dirt')
    const wall = painted()
    for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) for (let h = 0; h < 2; h++) wall.set(key(X + i, Y + h, Z + j), 'cobblestone')
    const wb = worldBot(wall)
    for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) for (let h = 0; h < 2; h++) {
      assert.equal(castle.scaffoldShape(wb, ctx, at(wall, X + i, Y + h, Z + j)), false, `2-wide wall ${i},${h},${j}`)
    }
    const floating = painted()
    for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) floating.set(key(X + i, Y + 4, Z + j), 'cobblestone')
    assert.equal(castle.scaffoldShape(worldBot(floating), ctx, at(floating, X + 1, Y + 4, Z)), false, '2-wide bridge')
    const plan = blueprint.absPlan(SITE, 0, V).cells.find((c) => c.kind === 'stone' && c.dy === 2)
    assert.equal(castle.scaffoldShape(worldBot(cells), ctx, at(cells, plan.x, plan.y, plan.z)), false, 'cobblestone plan cell')
    const fence = blueprint.decorPlan(SITE, 0, V).cells.find((c) => c.kind === 'fence')
    assert.equal(castle.scaffoldShape(worldBot(cells), ctx, at(cells, fence.x, fence.y, fence.z)), false, 'laid fence decor')
    const bed = painted(); bed.set(key(X, Y, Z), 'red_bed')
    assert.equal(castle.scaffoldShape(worldBot(bed), ctx, at(bed, X, Y, Z)), false, 'bed')
  })
  it('a tower against a castle wall or window is lone (plan neighbours do not count above the floor)', () => {
    const pane = blueprint.decorPlan(SITE, 0, V).cells.find((c) => c.kind === 'pane' && c.dy >= 3)
    const cells = painted()
    let spot = null
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const k = key(pane.x + dx, pane.y, pane.z + dz)
      if (cells.get(k) === undefined || cells.get(k) === 'air') { spot = { x: pane.x + dx, z: pane.z + dz }; break }
    }
    assert.ok(spot, 'an open side of the window')
    for (let y = pane.y - 3; y <= pane.y; y++) if (!cells.has(key(spot.x, y, spot.z))) cells.set(key(spot.x, y, spot.z), 'cobblestone')
    const bot = worldBot(cells)
    assert.equal(castle.scaffoldShape(bot, ctx, at(cells, spot.x, pane.y, spot.z)), true, 'beside the pane')
    const list = pass(bot, { castle: st3() })
    assert.ok(has(list, spot.x, pane.y, spot.z), 'listed post-complete')
  })
})

describe('g0z.61 rig seeds (castle-replay litterSeeds)', () => {
  it('30 litter items all sweep by shape in a full pass, the 5 player structures never', () => {
    const { litterSeeds, seedCastleCells } = require('../tools/castle-replay')
    const st = st3()
    const seeds = litterSeeds(st)
    assert.equal(seeds.litter.length, 30)
    assert.deepEqual(seeds.litter.map((o) => o.what).reduce((m, w) => ({ ...m, [w]: (m[w] || 0) + 1 }), {}), { tower: 1, yard: 9, bridge: 10, outside: 10 })
    assert.equal(seeds.litter.find((o) => o.what === 'tower').cells.length, 4)
    assert.deepEqual(seeds.player.map((o) => o.what), ['wall', 'path', 'chest', 'bed', 'post'])
    // The rig world: the seeded castle (rcon setblocks) on a dirt pad, then the seeds.
    const cells = new Map()
    for (const c of seedCastleCells(st)) cells.set(key(c.x, c.y, c.z), c.block.split('[')[0])
    for (const o of [...seeds.litter, ...seeds.player]) for (const c of o.cells) cells.set(key(c.x, c.y, c.z), c.block.split('[')[0])
    const bot = worldBot(cells)
    const list = pass(bot, { castle: st })
    for (const o of seeds.litter) for (const c of o.cells) assert.ok(has(list, c.x, c.y, c.z), `${o.what} ${c.x},${c.y},${c.z}`)
    for (const o of seeds.player) for (const c of o.cells) assert.ok(!has(list, c.x, c.y, c.z), `player ${o.what} ${c.x},${c.y},${c.z}`)
    const litterK = new Set(seeds.litter.flatMap((o) => o.cells).map((c) => key(c.x, c.y, c.z)))
    assert.deepEqual(list.filter((c) => !litterK.has(key(c.x, c.y, c.z))).map((c) => key(c.x, c.y, c.z)), [], 'nothing else in the seeded castle')
  })
})

describe('g0z.61 own blocks, players, idx', () => {
  it('own scaffold in the band sweeps, own beds/chests never', () => {
    const cells = painted()
    cells.set(key(SITE.x - 1, SITE.y, SITE.z + 2), 'red_bed')
    cells.set(key(SITE.x - 1, SITE.y, SITE.z + 4), 'oak_planks')
    cells.set(key(SITE.x - 1, SITE.y, SITE.z + 6), 'cobblestone')
    cells.set(key(SITE.x - 1, SITE.y, SITE.z + 7), 'cobblestone')
    cells.set(key(SITE.x - 1, SITE.y - 1, SITE.z + 6), 'dirt')
    const placed = new Set([key(SITE.x - 1, SITE.y, SITE.z + 2), key(SITE.x - 1, SITE.y, SITE.z + 4), key(SITE.x - 1, SITE.y, SITE.z + 6), key(SITE.x - 1, SITE.y, SITE.z + 7)])
    const list = pass(worldBot(cells), { castle: st3(), placedByBot: placed })
    assert.ok(!has(list, SITE.x - 1, SITE.y, SITE.z + 2), 'bed')
    assert.ok(!has(list, SITE.x - 1, SITE.y, SITE.z + 4), 'planks')
    assert.ok(has(list, SITE.x - 1, SITE.y, SITE.z + 6), 'own cobble on the ground (not a lone shape)')
  })
  it('a player within 8 holds the cell without a strike; beyond 8 it clears', () => {
    const cells = painted(2) // v2: this fake has no Block.getProperties (read by src/behaviours/castle.js:172 stateAt), so v3 stairs would read undone
    const c = { x: SITE.x - 10, y: SITE.y, z: SITE.z + 13 }
    cells.set(key(c.x, c.y, c.z), 'dirt')
    const players = { Owner: { username: 'Owner', entity: { position: { x: c.x + 5, y: c.y, z: c.z } } } }
    const bot = worldBot(cells, { players })
    const ctx = { castle: st3({ blueprintVersion: 2 }) }
    pass(bot, ctx)
    assert.notEqual(castle.menuFact(bot, ctx), 'clear', 'held by the player')
    castle(bot, ctx)
    assert.deepEqual(Object.keys(ctx.castle.blocked), [], 'no strike')
    players.Owner.entity.position = { x: c.x + 9, y: c.y, z: c.z }
    assert.equal(castle.menuFact(bot, ctx), 'clear', 'free again')
  })
  it('BOT_PEER_USERNAME within 8 never holds a cell; another player still does', () => {
    const cells = painted(2) // v2: same fake limit as above (castle.js:172 stateAt)
    const c = { x: SITE.x - 10, y: SITE.y, z: SITE.z + 13 }
    cells.set(key(c.x, c.y, c.z), 'dirt')
    const players = { IdkBot: { username: 'IdkBot', entity: { position: { x: c.x + 2, y: c.y, z: c.z } } } }
    const bot = worldBot(cells, { players })
    const ctx = { castle: st3({ blueprintVersion: 2 }) }
    const prev = process.env.BOT_PEER_USERNAME
    process.env.BOT_PEER_USERNAME = 'IdkBot'
    try {
      pass(bot, ctx)
      assert.equal(castle.menuFact(bot, ctx), 'clear', 'the peer bot is no player')
      players.Owner = { username: 'Owner', entity: { position: { x: c.x + 3, y: c.y, z: c.z } } }
      assert.notEqual(castle.menuFact(bot, ctx), 'clear', 'a real player holds it')
    } finally {
      if (prev === undefined) delete process.env.BOT_PEER_USERNAME
      else process.env.BOT_PEER_USERNAME = prev
    }
  })
  it('an empty band does not hide strip litter: the first menu call words clear', () => {
    const cells = painted(2) // v2: castle.js:172 stateAt, as above
    cells.set(key(SITE.x - 10, SITE.y, SITE.z + 13), 'dirt')
    const bot = worldBot(cells)
    const ctx = { castle: st3({ blueprintVersion: 2 }) }
    assert.equal(castle.menuFact(bot, ctx), 'clear', 'strips scanned until a workable cell')
  })
  it('idx unique over the whole grown box and bandOf inverts it', () => {
    const st = st3()
    const seen = new Set()
    for (let dx = -R; dx < w + R; dx++) {
      for (let dz = -R; dz < d + R; dz++) {
        for (let dy = -blueprint.NIGHT_BAND_BELOW; dy <= 16; dy++) {
          const cell = castle.litterCell(st, d, SITE.x + dx, SITE.y + dy, SITE.z + dz)
          assert.ok(!seen.has(cell.idx), `dup ${dx},${dy},${dz}`)
          seen.add(cell.idx)
          assert.ok(cell.idx >= castle.LITTER_BAND_BASE && cell.idx < blueprint.DECOR_BASE)
          const back = castle.bandOf(st, cell.idx)
          assert.ok(back && back.x === cell.x && back.y === cell.y && back.z === cell.z, `bandOf ${dx},${dy},${dz}`)
        }
      }
    }
    assert.equal(castle.bandOf(st, 2100000), null, 'a g0z.44 band idx prunes')
    assert.equal(castle.bandOf(st, blueprint.DECOR_BASE), null, 'decor idx space')
  })
  it('idx unique over site box and boxOf inverts it (idkcraft-qxql.16)', () => {
    const st = st3()
    const seen = new Set()
    for (let dx = 0; dx < w; dx++) {
      for (let dz = 0; dz < d; dz++) {
        for (let dy = 0; dy <= 16; dy++) {
          const idx = castle.LITTER_BOX_BASE + (dx * d + dz) * 40 + dy
          assert.ok(!seen.has(idx), `dup ${dx},${dy},${dz}`)
          seen.add(idx)
          assert.ok(idx >= castle.LITTER_BOX_BASE && idx < castle.LITTER_BAND_BASE)
          const back = castle.boxOf(st, idx)
          assert.ok(back && back.x === SITE.x + dx && back.y === SITE.y + dy && back.z === SITE.z + dz && back.kind === 'air' && back.dy === dy, `boxOf ${dx},${dy},${dz}`)
        }
      }
    }
    assert.equal(castle.boxOf(st, castle.LITTER_BOX_BASE - 1), null, 'below base')
    assert.equal(castle.boxOf(st, castle.LITTER_BAND_BASE), null, 'band base')
    assert.equal(castle.boxOf(st, blueprint.DECOR_BASE), null, 'decor base')
  })
  it('unreachable litter cell retires after LITTER_MAX_TRIES (idkcraft-qxql.16)', () => {
    const st = st3()
    const ctx = { castle: st }
    const cell = { x: SITE.x + 2, y: SITE.y + 10, z: SITE.z + 2, kind: 'air', idx: castle.LITTER_BOX_BASE + 50 }
    const now = 1000000
    castle.blockCell(ctx, st, cell, 'unreachable', now)
    const k = `3:${cell.idx}`
    assert.equal(st.blocked[k].tries, 1)
    assert.equal(st.blocked[k].retired, undefined)
    castle.blockCell(ctx, st, cell, 'unreachable', now + 40000)
    assert.equal(st.blocked[k].tries, 2)
    assert.equal(st.blocked[k].retired, undefined)
    castle.blockCell(ctx, st, cell, 'unreachable', now + 120000)
    assert.equal(st.blocked[k].tries, 3)
    assert.equal(st.blocked[k].retired, true)
  })
  it('y7z3: fleet litter stalled underfoot yields until timed requeue', () => {
    const st = { ...st3(), fleetProject: 23 }
    const cell = { x: 195, y: 82, z: 21, kind: 'air', idx: castle.LITTER_BOX_BASE + 50 }
    const near = { entity: { position: { x: 195.5, y: 83, z: 21.5 } }, players: {} }
    castle.blockCell({ castle: st }, st, cell, 'in-reach-stall', 1000000)
    assert.equal(st.blocked[`3:${cell.idx}`].retired, true)
    assert.equal(castle.nextLitter(st, [cell], 1100000, near), null)
    castle.requeueRetired(near, {}, st, 1700000)
    assert.equal(castle.nextLitter(st, [cell], 1700000, near), cell)
  })
  it('fleet litter unreachable retires for this body on the first fail (h0lo.44)', () => {
    const st = { ...st3(), fleetProject: 1 }
    const ctx = { castle: st }
    const cell = { x: SITE.x + 2, y: SITE.y + 10, z: SITE.z + 2, kind: 'air', idx: castle.LITTER_BOX_BASE + 50 }
    castle.blockCell(ctx, st, cell, 'unreachable', 1000000)
    assert.equal(st.blocked[`3:${cell.idx}`].retired, true)
    const far = { entity: { position: { x: cell.x + 0.5, y: cell.y - 20, z: cell.z + 0.5 } }, players: {} }
    const near = { entity: { position: { x: cell.x + 1.5, y: cell.y, z: cell.z + 0.5 } }, players: {} }
    assert.equal(castle.nextLitter(st, [cell], 2000000, far), null, 'retired out of reach')
    assert.equal(castle.nextLitter(st, [cell], 2000000, near), cell, 'retired but now in reach')
    // Never forever: the requeue reopens it after RETIRE_MS; solo litter stays skipped.
    const k = `3:${cell.idx}`
    castle.requeueRetired(far, {}, st, 1000000 + 5 * 60 * 1000)
    assert.equal(st.blocked[k].retired, true, 'still retired inside the bound')
    castle.requeueRetired(far, {}, st, 1000000 + 11 * 60 * 1000)
    assert.equal(st.blocked[k].retired, false, 'requeued after the bound')
    const solo = st3()
    castle.blockCell({ castle: solo }, solo, cell, 'unreachable', 1000000)
    castle.blockCell({ castle: solo }, solo, cell, 'unreachable', 1000000)
    castle.blockCell({ castle: solo }, solo, cell, 'unreachable', 1000000)
    castle.requeueRetired(far, {}, solo, 1000000 + 11 * 60 * 1000)
    assert.equal(solo.blocked[k].retired, true, 'solo litter stays skipped')
  })
})

// Owner 2026-11-17: leftover scaffold of any material around the walls clears
// after a restart (no placedByBot); hills and out-of-apron blocks stay.
describe('leftover scaffold sweep', () => {
  it('pillar 3 out clears, hill at grade and out-of-apron stay', () => {
    const cells = painted()
    const zc = SITE.z + 13
    for (let y = SITE.y; y < SITE.y + 6; y++) cells.set(key(SITE.x - 4, y, zc), y % 2 ? 'gravel' : 'cobblestone')
    for (let dx = -12; dx <= -8; dx++) for (let dz = 0; dz < 4; dz++) {
      cells.set(key(SITE.x + dx, SITE.y, zc + dz), 'dirt')
      cells.set(key(SITE.x + dx, SITE.y + 1, zc + dz), 'grass_block')
    }
    cells.set(key(SITE.x - R - 2, SITE.y + 3, zc), 'cobblestone')
    const list = pass(worldBot(cells), { castle: st3(), placedByBot: new Set() })
    for (let y = SITE.y; y < SITE.y + 6; y++) assert.ok(has(list, SITE.x - 4, y, zc), `pillar dy ${y - SITE.y}`)
    assert.ok(!list.some((c) => c.x >= SITE.x - 12 && c.x <= SITE.x - 8 && c.z >= zc && c.z < zc + 4), 'hill kept')
    assert.ok(!has(list, SITE.x - R - 2, SITE.y + 3, zc), 'outside apron kept')
  })
})

it('stops chasing buried and submerged apron cells while preserving an exposed post, moat and unloaded skips', () => {
  const cells = painted()
  const st = st3({ fleetProject: 21 })
  const bot = worldBot(cells)
  const x = SITE.x - 10, y = SITE.y - 4, z = SITE.z
  const post = dz => castle.litterCell(st, d, x, y, z + dz)
  const id = dz => '3:' + post(dz).idx
  const moat = blueprint.absPlan(SITE, 0, V).cells.find(c => c.kind === 'dig' && c.dy === -2)
  cells.set(key(moat.x, moat.y, moat.z), 'cobblestone')
  for (const dz of [0, 4, 8, 12, 16]) {
    st.blocked[id(dz)] = { retired: true, why: 'unreachable' }
    for (let h = y; h < SITE.y; h++) for (let dx = -1; dx <= 1; dx++) for (let j = -1; j <= 1; j++) {
      cells.set(key(x + dx, h, z + dz + j), 'air')
    }
    cells.set(key(x, y, z + dz), 'dirt')
  }
  cells.set(key(x, y + 1, z), 'water')
  cells.set(key(x, y + 3, z + 4), 'stone')
  cells.set(key(x, y, z + 8), 'air')
  const read = bot.blockAt
  bot.blockAt = p => p.x === x && p.z === z + 12 ? null : read(p)
  const list = castle.litterTargets(bot, { castle: st }, st, Date.now(), true)
  assert.ok(has(list, moat.x, moat.y, moat.z))
  assert.ok(has(list, x, y, z + 16))
  for (const dz of [0, 4, 8]) {
    assert.ok(!has(list, x, y, z + dz))
    assert.equal(st.blocked[id(dz)], undefined)
  }
  for (const dz of [12, 16]) assert.ok(st.blocked[id(dz)].retired)
})

it('recovers a saved scaffold in a cluster beside a castle without touching carpets or the floor underneath', () => {
  const cells = painted()
  const st = st3({ fleetProject: 21 })
  const bot = worldBot(cells)
  bot.game = { dimension: 'overworld' }
  const x = SITE.x - 9, y = SITE.y + 2, z = SITE.z + 5
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) cells.set(key(x + i, y, z + j), 'cobblestone')
  const e = { x, y, z, name: 'cobblestone', dim: 'overworld', reason: 'recover' }
  const hit = override => castle.isLitter(bot, { castle: st, litter: [{ ...e, ...override }] }, st, x, y, z, w, d)
  assert.equal(hit({ dim: 'the_nether' }), false)
  assert.equal(hit({ name: 'dirt' }), false)
  assert.equal(hit({}), true)
  const ctx = { castle: st, litter: [e] }
  const now = Date.now()
  const pending = () => castle.litterTargets(bot, ctx, st, now, true).find(o => o.x === x && o.y === y && o.z === z)
  assert.equal(pending()?.sweepName, 'cobblestone')
  cells.set(key(x, y + 1, z), 'red_carpet')
  assert.equal(hit({}), false)
  assert.equal(castle.isLitter(bot, ctx, st, x, y + 1, z, w, d), false)
  assert.equal(pending(), undefined)
  cells.set(key(x, y, z), 'white_carpet')
  assert.equal(pending(), undefined)
})

it('castle litter defers the entire scaffold while another worker is aloft', () => {
  const st = st3({ site: { x: 8, y: 65, z: -12 }, rot: 2, fleetProject: true })
  const cells = new Map()
  for (let y = 65; y < 79; y++) cells.set(key(18, y, 23), 'dirt')
  const bot = worldBot(cells)
  const litter = y => castle.isLitter(bot, {}, st, 18, y, 23, w, d)
  assert.equal(litter(65), true)
  bot.players.peer = { entity: { position: new Vec3(18.5, 79, 23.5) } }
  for (let y = 65; y < 79; y++) assert.equal(litter(y), false)
  bot.players.peer.entity.position.x++
  assert.equal(litter(65), true)
})

it('completed Gothic crew removes elevated debris before fetching torches', t => {
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  const v = 200006
  const cells = painted(v)
  const bot = worldBot(cells)
  const st = st3({ blueprintVersion: v, fleetProject: 23 })
  const ctx = { castle: st }
  const plan = blueprint.absPlan(SITE, 0, v).cells
  const stairs = new Map(plan.filter(c => c.kind === 'stairs').map(c => [key(c.x, c.y, c.z), blueprint.faceName(c.face)]))
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name.endsWith('_stairs')) b.getProperties = () => ({ facing: stairs.get(key(p.x, p.y, p.z)), half: 'bottom' })
    return b
  }
  const torch = plan.find(c => c.kind === 'torch')
  cells.set(key(torch.x, torch.y, torch.z), 'air')
  const p = key(SITE.x + 15, SITE.y + 4, SITE.z + 13)
  cells.set(p, 'dirt')
  castle.litterTargets(bot, ctx, st, Date.now(), true)
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.ok(ctx.castleWord.scaffoldSweep)
  ctx.step = 'castlefetch'
  ctx.stepStatus = 'running'
  assert.equal(castle.menuFact(bot, ctx), 'torch-none')
})

it('Gothic upkeep clears two outside rows and corners at grade, preserving equipment and the path floor', t => {
  t.mock.method(require('../src/fleet-castle'), 'isCurrent', () => true)
  const st = st3({ blueprintVersion: 200006, rot: 1, fleetProject: 23 })
  const ctx = { castle: st }
  const { x0, x1, z0, z1 } = blueprint.fenceBounds(st)
  const cells = new Map()
  const y = SITE.y
  const bot = worldBot(cells)
  const targets = [[x0 - 1, z0], [x1 + 2, z0 - 2], [x0, z1 + 2], [x0 - 2, z1 + 1]]
  for (const [x, z] of targets) cells.set(key(x, y, z), 'stone')
  cells.set(key(x0, y, z0), 'oak_fence')
  cells.set(key(x0, y, z0 - 2), 'short_grass')
  cells.set(key(x0, y, z0 - 3), 'short_grass')
  cells.set(key(x1, y, z1 + 1), 'grass_block')
  cells.set(key(x1, y + 1, z1 + 1), 'dirt')
  cells.set(key(x1, y + 2, z1 + 1), 'blast_furnace')
  const list = castle.litterTargets(bot, ctx, st, Date.now())
  assert.equal(ctx.castleLitter.next, 1)
  assert.equal(list.length, 5)
  assert.ok(list.every(c => c.verge && c.y === y))
  for (const [x, z] of targets) assert.ok(has(list, x, y, z))
  assert.ok(has(list, x0, y, z0 - 2))
  cells.set(key(x0 - 1, y + 1, z0), 'chest')
  assert.ok(!has(castle.litterTargets(bot, ctx, st, Date.now() + 10000), x0 - 1, y, z0))
})

it('routine Gothic upkeep finds a hanging log but leaves a grounded tree alone', () => {
  const st = st3({ blueprintVersion: 200006, fleetProject: 23 })
  const ctx = { castle: st }
  const cells = new Map()
  const bot = worldBot(cells)
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    b.getProperties = () => b.name === 'oak_leaves' ? { persistent: false, distance: 1 } : { axis: 'y' }
    return b
  }
  const x = SITE.x + 3, y = SITE.y + 5, z = SITE.z + 12
  for (const pos of [z, z + 10]) {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      cells.set(key(x + dx, y + 1, pos + dz), 'oak_leaves')
    }
    cells.set(key(x, y, pos), 'oak_log')
  }
  for (let h = SITE.y; h < y; h++) cells.set(key(x, h, z + 10), 'oak_log')
  const list = castle.litterTargets(bot, ctx, st, Date.now(), true).filter(o => o.crown)
  assert.equal(list.length, 1)
  assert.ok(has(list, x, y, z))
})

it('yzwo: a grounded cleaner waiting on the stair can clear exposed outside soil only', () => {
  const st = st3({ blueprintVersion: 200006, rot: 1, fleetProject: 23, phase: 'prep' })
  const { x0, z0 } = blueprint.fenceBounds(st)
  const cells = new Map()
  const bot = worldBot(cells)
  const access = { reserved: new Set() }
  const pick = () => castle.prepVerge(bot, { castle: st }, st, Date.now(), access, () => false)
  const y = SITE.y
  for (const x of [x0, x0 - 1, x0 - 2, x0 - 3]) cells.set(key(x, y, z0), 'dirt')
  cells.set(key(x0 - 1, y + 1, z0), 'chest')
  assert.equal(pick()?.x, x0 - 2)
  access.reserved.add(key(x0 - 2, y, z0))
  assert.equal(pick(), null)
  access.reserved.clear()
  cells.set(key(x0 - 2, y, z0), 'crafting_table')
  assert.equal(pick(), null)
  assert.equal(st.phase, 'prep')
})

it('targets exposed verge soil under collisionless short grass, never under a station', () => {
  const st = st3({ blueprintVersion: 200006, rot: 1, fleetProject: 23 })
  const soil = { x: 219, y: 66, z: 37, idx: 123, verge: true, sweepName: 'grass_block' }
  const tuft = { ...soil, y: 67, idx: 124, sweepName: 'short_grass' }
  const cells = new Map([['219,66,37', 'grass_block'], ['219,67,37', 'short_grass']])
  const bot = worldBot(cells)
  const pick = () => castle.nextLitter(st, [tuft, soil], Date.now(), bot)
  assert.equal(pick()?.idx, soil.idx)
  cells.set('219,67,37', 'stonecutter')
  assert.equal(castle.nextLitter(st, [soil], Date.now(), bot), null)
})

it('yzwo: peel the grass-topped bank during stair waits without disturbing stations or isolated blocks', () => {
  const st = st3({ blueprintVersion: 200006, rot: 1, fleetProject: 23, phase: 'prep' })
  const { x1, z0 } = blueprint.fenceBounds(st)
  const x = x1 + 2, y = SITE.y
  const cells = new Map()
  const bot = worldBot(cells)
  const pick = () => castle.prepVerge(bot, { castle: st }, st, Date.now(), { reserved: new Set() }, () => false)
  cells.set(key(x, y + 2, z0), 'grass_block')
  cells.set(key(x, y + 3, z0), 'short_grass')
  assert.equal(pick(), null)
  cells.set(key(x, y, z0), 'dirt')
  cells.set(key(x, y + 1, z0), 'dirt')
  assert.equal(pick()?.y, y + 2)
  cells.set(key(x, y + 3, z0), 'stonecutter')
  assert.equal(pick(), null)
  cells.delete(key(x, y + 3, z0))
  cells.delete(key(x, y + 2, z0))
  assert.equal(pick()?.y, y + 1)
})

it('Gothic sweep recognizes both low and suspended supports beside a wall, excluding the masonry', () => {
  const st = st3({ blueprintVersion: 200006, rot: 1, fleetProject: 23 })
  const ctx = { castle: st }
  const plan = blueprint.absPlan(SITE, st.rot, st.blueprintVersion)
  const cells = new Map()
  for (const dy of [1, 17]) {
    const wall = plan.cells.find(o => o.dy === dy && o.kind === 'stone' &&
      !plan.at.has(key(o.x - 1, o.y, o.z)))
    cells.set(key(wall.x, wall.y, wall.z), 'cobblestone')
    cells.set(key(wall.x - 1, wall.y, wall.z), dy === 17 ? 'grass_block' : 'andesite')
  }
  const bot = worldBot(cells)
  bot.blockDefinitionAt = p => ({ name: cells.get(key(p.x, p.y, p.z)) || 'air' })
  const list = castle.litterTargets(bot, ctx, st, Date.now(), true).filter(o => o.facade)
  assert.deepEqual(list.map(o => o.dy).sort((a, b) => a - b), [1, 17])
  assert.deepEqual(list.map(o => o.sweepName).sort(), ['andesite', 'grass_block'])
})

it('a lagging Gothic helper verifies every cell, then glazes while peers still clean', t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'isCurrent', () => true)
  t.mock.method(fleet, 'roster', () => ['lead', 'helper', 'other'])
  t.mock.method(fleet, 'memberIndex', () => 1)
  const st = st3({ blueprintVersion: 200006, phase: 'prep', fleetProject: 23 })
  const ctx = { castle: st }
  const plan = blueprint.absPlan(SITE, 0, 200006).cells
  const cells = painted(200006)
  const bot = worldBot(cells)
  bot.username = 'helper'
  const stairs = new Map(plan.filter(c => c.kind === 'stairs').map(c => [key(c.x, c.y, c.z), blueprint.faceName(c.face)]))
  const read = bot.blockAt
  bot.blockAt = p => {
    const b = read(p)
    if (b.name.endsWith('_stairs')) b.getProperties = () => ({ facing: stairs.get(key(p.x, p.y, p.z)), half: 'bottom' })
    return b
  }
  for (const o of blueprint.decorPlan(SITE, 0, 200006).cells) {
    if (o.kind === 'pane') cells.set(key(o.x, o.y, o.z), 'air')
  }
  for (const o of plan) if (o.kind === 'gate') cells.set(key(o.x, o.y, o.z), 'oak_fence_gate')
  const gap = plan.find(c => c.kind === 'stone')
  const k = key(gap.x, gap.y, gap.z)
  cells.set(k, 'air')
  const now = Date.now()
  castle.menuFact(bot, ctx, now)
  assert.equal(st.phase, 'prep')
  cells.set(k, 'cobblestone')
  cells.set(key(SITE.x + 15, SITE.y + 4, SITE.z + 13), 'dirt')
  assert.equal(castle.menuFact(bot, ctx, now + 61000), 'pane-none')
  assert.equal(st.phase, 'complete')
  assert.equal(ctx.castleWord.glazing, st)
  assert.equal(ctx.castleWord.left, 16)
  assert.equal(require('../src/behaviours/castlefetch').paneNeed(bot, ctx, { short: 16 }).sandNeed, 6)
  bot.inventory.items = () => [{ name: 'glass_pane', count: 16 }]
  assert.equal(castle.menuFact(bot, ctx, now + 62000), 'pane-batch')
})

it('Gothic door repair bridges the sill over deep air before facade or glazing work', async t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'isCurrent', () => true)
  const st = st3({ blueprintVersion: 200006, fleetProject: 23 })
  const ctx = { castle: st, work: true, step: 'castle', stepStatus: 'running' }
  const cells = painted(200006)
  const door = blueprint.absPlan(SITE, 0, 200006).cells.find(c => c.kind === 'door')
  const x = door.x, y = door.y - 1
  const bot = worldBot(cells)
  const apron = blueprint.rotatePlan([blueprint.blueprintOf(200006).ENTRANCE], 0, 200006)[0]
  const sign = Math.sign(door.z - SITE.z - apron.dz)
  const target = door.z + sign
  cells.set(key(x, y, door.z), 'oak_planks')
  for (let h = y; h >= y - 10; h--) cells.set(key(x, h, target), 'air')
  bot.entity.position = new Vec3(x + 0.5, door.y, door.z - sign + 0.5)
  bot.inventory.items = () => [{ name: 'cobblestone', count: 40 }]
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    cells.set(key(p.x, p.y, p.z), bot.heldItem.name)
  }
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.ok(ctx.castleWord.entranceFloor)
  castle(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cells.get(key(x, y, target)), 'cobblestone')
  assert.equal(cells.get(key(x, y - 1, target)), 'air')
  assert.equal(cells.get(key(x, y, door.z)), 'oak_planks')
})

it('bridges deep hall damage beyond the entrance without diverting the glazier', async t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'isCurrent', () => true)
  let member = 1
  t.mock.method(fleet, 'memberIndex', () => member)
  const st = st3({ blueprintVersion: 200006, fleetProject: 23 })
  const ctx = { castle: st, work: true, step: 'castle', stepStatus: 'running' }
  const cells = painted(200006)
  const door = blueprint.absPlan(SITE, 0, 200006).cells.find(c => c.kind === 'door')
  const home = require('../src/residence').castleHome(st)
  const p = require('../src/carpet-floor').floorCells(home).find(c =>
    c.y === SITE.y && Math.abs(c.z - door.z) > 14 && Math.abs(c.x - door.x) < 3)
  const bot = worldBot(cells)
  for (let h = 1; h <= 10; h++) cells.set(key(p.x, p.y - h, p.z), 'air')
  bot.entity.position = p.offset(1.5, 0, 0.5)
  bot.inventory.items = () => [{ name: 'cobblestone', count: 40 }]
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (ref, face) => {
    const q = ref.position.plus(face)
    cells.set(key(q.x, q.y, q.z), bot.heldItem.name)
  }
  castle.menuFact(bot, ctx)
  assert.ok(!ctx.castleWord?.entranceFloor)
  member = 0
  assert.equal(castle.menuFact(bot, ctx), 'clear')
  assert.ok(ctx.castleWord.entranceFloor)
  castle(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cells.get(key(p.x, p.y - 1, p.z)), 'cobblestone')
  assert.equal(cells.get(key(p.x, p.y - 2, p.z)), 'air')
})

it('Gothic inner bank strips low clay and stone top-down, preserving the ground and chest stands', async t => {
  const fleet = require('../src/fleet-castle')
  t.mock.method(fleet, 'isCurrent', () => true)
  t.mock.method(fleet, 'memberIndex', () => 2)
  const st = st3({ blueprintVersion: 200006, fleetProject: 23 })
  const ctx = { castle: st, work: true, step: 'castle', stepStatus: 'running' }
  const cells = painted(200006)
  const { x, z } = require('../src/behaviours/castle-yard').yard(st).tiles[0]
  const y = SITE.y
  const bot = worldBot(cells)
  bot.entity.position = new Vec3(x + 2.5, y, z + 0.5)
  cells.set(key(x, y, z), 'stone')
  cells.set(key(x, y + 1, z), 'clay')
  cells.set(key(x + 1, y, z), 'dirt')
  cells.set(key(x + 1, y + 1, z), 'chest')
  bot.dig = async (b, _, face, canDig) => {
    if (canDig()) cells.set(key(b.position.x, b.position.y, b.position.z), 'air')
  }
  castle.litterTargets(bot, ctx, st, Date.now(), true)
  for (const h of [y + 1, y]) {
    assert.equal(castle.menuFact(bot, ctx), 'clear')
    assert.ok(ctx.castleWord.groundWork)
    castle(bot, ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cells.get(key(x, h, z)), 'air')
  }
  assert.equal(cells.get(key(x + 1, y, z)), 'dirt')
  assert.equal(bot.blockAt(new Vec3(x, y - 1, z)).name, 'dirt')
})

it('inner bank excludes the moat and wall in all rotations and plants only on level soil', async () => {
  const grounds = require('../src/behaviours/castle-yard')
  for (const rot of [0, 1, 2, 3]) {
    const st = st3({ blueprintVersion: 200006, rot })
    const { tiles, contains } = grounds.yard(st)
    assert.equal(tiles.length, 1173)
    const plan = blueprint.absPlan(SITE, rot, 200006).cells
    assert.ok(!plan.some(p => (p.kind === 'dig' || (p.kind === 'stone' && p.y === SITE.y)) && contains(p.x, p.z)))
  }
  const st = st3({ blueprintVersion: 200006 })
  const cells = painted(200006)
  const bot = worldBot(cells)
  bot.inventory.items = () => [{ name: 'poppy', count: 2 }]
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    if (!canPlace()) return
    const p = ref.position.plus(face)
    cells.set(key(p.x, p.y, p.z), 'poppy')
  }
  const sites = grounds.yard(st).tiles.map(p => ({ ...p, y: SITE.y }))
  for (const p of sites) await grounds.plant(bot, st, p, () => false)
  assert.ok(![...cells.values()].includes('poppy'))
  for (const p of sites) await grounds.plant(bot, st, p, () => true)
  const planted = [...cells.values()].filter(n => n === 'poppy')
  assert.ok(planted.length && planted.length < sites.length / 10)
})
