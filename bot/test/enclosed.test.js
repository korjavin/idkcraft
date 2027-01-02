'use strict'
const { describe, it } = require('node:test')
const assert = require('node:assert')
const enclosed = require('../src/enclosed')

// Bot at (3,64,8) boxed in: the castle wall plan cell (3,64,7)+(3,65,7) to the
// north (laid stone, protected), foreign bedrock on the other three sides.
function world(wall = 'stone') {
  const blocks = new Map()
  const set = (x, y, z, name) => blocks.set(`${x},${y},${z}`, name)
  for (let x = 0; x < 8; x++) for (let z = 4; z < 12; z++) set(x, 63, z, 'stone')
  for (const [x, z] of [[4, 8], [2, 8], [3, 9]]) { set(x, 64, z, 'bedrock'); set(x, 65, z, 'bedrock') }
  set(3, 64, 7, wall); set(3, 65, 7, wall)
  const at = (p) => {
    const name = blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) || 'air'
    return { name, position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  let goal = null
  const bot = {
    entity: { position: { x: 3.5, y: 64, z: 8.5 }, onGround: true },
    blockAt: at,
    dig: async (b) => { blocks.delete(`${b.position.x},${b.position.y},${b.position.z}`) },
    equip: async () => {},
    pathfinder: { get goal() { return goal }, setGoal: (g) => { goal = g } },
  }
  const ctx = { castle: { site: { x: 0, y: 64, z: 0 }, rot: 0 }, lastPathStatus: 'noPath' }
  return { bot, ctx, blocks }
}
const flush = () => new Promise((r) => setImmediate(r))

describe('enclosed escape (prod 2026-11-15 bot3 trapped in its castle)', () => {
  it('noPath on one target never trips; 3 distinct targets in 60 s does, and the own wall opens', async () => {
    const { bot, ctx, blocks } = world()
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      bot.pathfinder.setGoal({ x: 50, y: 64, z: 50 })
      assert.equal(enclosed.tick(bot, ctx, 1000), false)
      assert.equal(enclosed.tick(bot, ctx, 2000), false) // same target again
      bot.pathfinder.setGoal({ x: -50, y: 64, z: 0 })
      assert.equal(enclosed.tick(bot, ctx, 3000), false)
      bot.pathfinder.setGoal({ x: 0, y: 70, z: 90 })
      assert.equal(enclosed.tick(bot, ctx, 4000), true)
      assert.ok(logs.includes('enclosed at 3,64,8'))
      for (let i = 0; i < 4; i++) { enclosed.tick(bot, ctx, 5000 + i); await flush() }
      assert.ok(!blocks.has('3,64,7') && !blocks.has('3,65,7'), 'own wall doorway opened')
      assert.equal(blocks.get('4,64,8'), 'bedrock', 'foreign blocks untouched')
      assert.deepStrictEqual(ctx.enclosedEscapes.map((c) => `${c.x},${c.y},${c.z}`).sort(), ['3,64,7', '3,65,7'])
      assert.equal(ctx.castleCursor, 0) // re-lay pass
      assert.deepStrictEqual({ x: bot.pathfinder.goal.x, z: bot.pathfinder.goal.z }, { x: 3, z: 7 })
      bot.entity.position = { x: 3.5, y: 64, z: 7.5 }
      assert.equal(enclosed.tick(bot, ctx, 9000), false)
      assert.ok(logs.some((l) => l.startsWith('enclosed escape mode=door broken=2 outcome=out')))
    } finally { console.log = orig }
  })
  it('h0lo.43: noPath during a live access build never counts (prod bot5 62x false enclosed)', () => {
    const { bot, ctx } = world()
    const now = Date.now()
    ctx.reachBuild = { x: 0, y: 80, z: 0, since: now, until: now + 60000, how: 'baritone' }
    for (const [i, g] of [[1, 1], [-2, 0], [0, 3], [4, 4]].entries()) {
      bot.pathfinder.setGoal({ x: g[0], y: 76, z: g[1] })
      assert.equal(enclosed.tick(bot, ctx, now + i * 1000), false)
    }
    // Goals away from the access target still count.
    for (const [i, g] of [[50, 50], [-50, 0], [0, 90]].entries()) {
      bot.pathfinder.setGoal({ x: g[0], y: 64, z: g[1] })
      enclosed.tick(bot, ctx, now + 5000 + i * 1000)
    }
    assert.ok(ctx.enclosedUntil > 0, 'a real cage still trips')
  })
  it('a thick own wall under a roof: never breaks more than MAX_OWN own cells (prod 12:00 tore up 20)', async () => {
    const { bot, ctx, blocks } = world()
    for (const z of [5, 6]) { blocks.set(`3,64,${z}`, 'stone'); blocks.set(`3,65,${z}`, 'stone') }
    for (const z of [5, 6, 7, 8]) blocks.set(`3,66,${z}`, 'stone') // roof: the tunnel is still inside
    const goTo = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = (g) => { goTo(g); if (g && !Number.isFinite(g.x)) return; if (g) bot.entity.position = { x: g.x + 0.5, y: g.y, z: g.z + 0.5 } }
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); bot.entity.position = { x: 3.5, y: 64, z: 8.5 }; enclosed.tick(bot, ctx, 1000 + i) }
      assert.ok(logs.includes('enclosed at 3,64,8'))
      let t = 2000
      while (!logs.some((l) => l.startsWith('enclosed escape outcome=')) && t < 2100) { enclosed.tick(bot, ctx, t++); await flush() }
      assert.ok(ctx.enclosedEscapes.length <= enclosed.MAX_OWN, logs.join('\n'))
      assert.equal(blocks.get('3,64,5'), 'stone', 'third layer untouched')
      assert.ok(logs.some((l) => /^enclosed escape mode=door broken=[0-4] outcome=refused/.test(l)), logs.join('\n'))
      assert.equal(blocks.get('3,66,6'), 'stone', 'roof untouched')
    } finally { console.log = orig }
  })
  it('recover digs share the own-castle allowance only while enclosed', () => {
    const { bot, ctx } = world()
    const { denyReason } = require('../src/behaviours/util')
    const wall = bot.blockAt({ x: 3, y: 65, z: 7 })
    const rctx = { ...ctx, recovery: {} }
    assert.equal(denyReason(bot, wall, rctx), 'protected')
    rctx.enclosedUntil = Date.now() + 60000
    assert.equal(denyReason(bot, wall, rctx), null)
    assert.equal(denyReason(bot, wall, { ...rctx, recovery: null }), 'protected')
  })
  it('recover stuck digs share the ladder (prod 2026-11-16 bot3 dig_through failed:protected x41): own cell digs + re-lay, danger refuses, cheapest first', () => {
    const { bot, ctx } = world()
    ctx.recovery = { action: 'dig_through' }
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      const wall = bot.blockAt({ x: 3, y: 65, z: 7 })
      // prod bot3 2026-11-19: own plan cells only once no walkable exit is confirmed
      assert.equal(enclosed.stuckDeny(bot, ctx, wall), 'own-walkable', 'not enclosed: walk, not dig the castle')
      assert.equal(enclosed.stuckCost(bot, ctx, wall), Infinity)
      assert.equal(enclosed.stuckDeny(bot, ctx, wall, true), null, 'plan-cell approach may')
      ctx.enclosedEscapes = []
      ctx.enclosedUntil = Date.now() + 60000
      assert.equal(enclosed.stuckDeny(bot, ctx, wall), null, 'enclosed: own castle cell is the last resort')
      assert.deepStrictEqual(ctx.enclosedEscapes.map((c) => `${c.x},${c.y},${c.z}`), ['3,65,7'])
      assert.equal(ctx.castleCursor, 0)
      assert.ok(ctx.ownBreakUntil > Date.now(), 'pathfinder own-break window opens')
      assert.equal(enclosed.stuckDeny(bot, ctx, bot.blockAt({ x: 4, y: 64, z: 8 })), 'unbreakable')
      assert.equal(enclosed.stuckDeny(bot, ctx, { name: 'lava', position: { x: 0, y: 64, z: 0 }, boundingBox: 'empty' }), 'liquid')
      assert.ok(enclosed.stuckCost(bot, ctx, wall) > enclosed.stuckCost(bot, ctx, { name: 'dirt', position: { x: 9, y: 64, z: 9 }, boundingBox: 'block' }))
    } finally { console.log = orig }
  })
  it('recover summary logs every 10 min (escapes/dugPlan/dugOther/pillar)', () => {
    const { recoverNote } = require('../src/behaviours/util')
    const ctx = {}
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      recoverNote(ctx, 'escapes', 0)
      recoverNote(ctx, 'dugPlan', 1)
      recoverNote(ctx, 'pillar', 2)
      assert.equal(logs.length, 0)
      recoverNote(ctx, 'dugOther', 600000)
      assert.deepStrictEqual(logs, ['recover summary escapes=1 dugPlan=1 dugOther=1 pillar=1'])
      assert.equal(ctx.recoverTally, null)
    } finally { console.log = orig }
  })
  it('refuses only on physics: unbreakable walls all round', () => {
    const { bot, ctx, blocks } = world('bedrock')
    const orig = console.log
    const logs = []
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      assert.ok(logs.some((l) => l.startsWith('enclosed escape refused: no breakable doorway, no climb, no descent')))
      assert.equal(blocks.get('3,64,7'), 'bedrock')
    } finally { console.log = orig }
  })
  it('foreign builds and containers are candidates, last resort: natural < own < foreign < chest', () => {
    const { bot, ctx, blocks } = world('oak_planks') // north: someone else's planks
    blocks.set('2,64,8', 'chest'); blocks.set('2,65,8', 'air') // west: a chest
    blocks.set('4,64,8', 'stone'); blocks.set('4,65,8', 'stone') // east: own? no, natural stone off plan
    const order = enclosed.pickExits(bot, ctx, { x: 3, y: 64, z: 8 }).map((d) => `${d.dx},${d.dz}`)
    assert.deepStrictEqual(order, ['1,0', '0,-1', '-1,0'])
  })
  it('a broken chest: walks over its drops before going on', async () => {
    const { bot, ctx, blocks } = world('bedrock')
    blocks.set('2,64,8', 'chest'); blocks.delete('2,65,8')
    bot.entities = {}
    bot.dig = async (b) => { blocks.delete(`${b.position.x},${b.position.y},${b.position.z}`); bot.entities[1] = { name: 'item', position: { x: 2.5, y: 64, z: 8.5 } } }
    const log = console.log
    const logs = []
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      await flush()
      enclosed.tick(bot, ctx, 2000)
    } finally { console.log = log }
    assert.ok(logs.some((l) => l.startsWith('enclosed escape broke keep chest at 2,64,8')), logs.join('\n'))
    assert.deepStrictEqual({ x: bot.pathfinder.goal.x, y: bot.pathfinder.goal.y, z: bot.pathfinder.goal.z }, { x: 2, y: 64, z: 8 })
  })
  it('never opens over a drop', () => {
    const { bot, ctx, blocks } = world()
    blocks.delete('3,63,7')
    assert.equal(enclosed.pickExit(bot, ctx, { x: 3, y: 64, z: 8 }), null)
  })
  it('open sky + scaffold: climbs onto the wall top first, breaks nothing', async () => {
    const { bot, ctx, blocks } = world()
    for (const [x, z] of [[4, 8], [2, 8], [3, 9]]) blocks.set(`${x},66,${z}`, 'bedrock') // 3-high foreign sides
    bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
    const goTo = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = (g) => { goTo(g); if (g && Number.isFinite(g.x) && g.y === 66) bot.entity.position = { x: g.x + 0.5, y: g.y, z: g.z + 0.5 } }
    const orig = enclosed.pillar
    let placed = 0
    enclosed.pillar = (b) => { const y = Math.floor(b.entity.position.y); blocks.set(`3,${y},8`, 'dirt'); b.entity.position = { x: 3.5, y: y + 1, z: 8.5 }; placed++; return 'done' }
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      for (let t = 2000; t < 2020 && !logs.some((l) => l.includes('outcome=')); t++) { enclosed.tick(bot, ctx, t); await flush() }
      assert.equal(placed, 2)
      assert.equal(blocks.get('3,64,7'), 'stone', 'own wall kept')
      assert.ok(logs.some((l) => l.startsWith('enclosed escape mode=up broken=0 outcome=out')), logs.join('\n'))
      assert.equal(ctx.recovery, null)
    } finally { console.log = log; enclosed.pillar = orig }
  })
  it('trapsSelf: the cell that closes the last gap is deferred, with an exit stance outside', () => {
    // Bot at (3,64,8) in a 1-wide corridor: bedrock both sides along z, open to -z and +z.
    const { bot, blocks } = world()
    blocks.delete('3,64,7'); blocks.delete('3,65,7'); blocks.delete('3,64,9'); blocks.delete('3,65,9')
    for (let z = 4; z < 12; z++) for (const x of [2, 4]) { blocks.set(`${x},64,${z}`, 'bedrock'); blocks.set(`${x},65,${z}`, 'bedrock') }
    for (const x of [2, 3, 4]) { blocks.set(`${x},64,11`, 'bedrock'); blocks.set(`${x},65,11`, 'bedrock') } // +z dead end
    for (let z = -20; z < 4; z++) for (let x = -20; x < 20; x++) blocks.set(`${x},63,${z}`, 'stone') // open floor beyond -z
    assert.equal(enclosed.trapsSelf(bot, { x: 3, y: 65, z: 2 }), null, 'far side placement: harmless')
    const exit = enclosed.trapsSelf(bot, { x: 3, y: 64, z: 6 })
    assert.ok(exit && exit.z < 6, `exit beyond the cell, got ${JSON.stringify(exit)}`)
  })
  it('castle progress: escape-opened cells re-lay without a damage line', () => {
    const castle = require('../src/behaviours/castle')
    const cells = [0, 1, 2].map((i) => ({ idx: i, kind: 'stone', x: i, y: 65, z: 7 }))
    const w = new Map(cells.map((c) => [`${c.x},${c.y},${c.z}`, 'stone']))
    const bot = { blockAt: (p) => ({ name: w.get(`${p.x},${p.y},${p.z}`) || 'air' }) }
    const st = { site: { x: 0, y: 64, z: 0 }, rot: 0 }
    const ctx = {}
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      castle.progress(bot, st, cells, ctx)
      w.delete('1,65,7')
      ctx.enclosedEscapes = [{ x: 1, y: 65, z: 7, name: 'stone' }]
      ctx.castleCursor = 3
      castle.progress(bot, st, cells, ctx)
    } finally { console.log = log }
    assert.ok(logs.includes('castle relay escape=1'), logs.join('\n'))
    assert.ok(!logs.some((l) => l.startsWith('castle damage')))
    assert.equal(ctx.castleDangerAt, undefined)
    assert.equal(ctx.castleCursor, 0, 'scan re-reads from 0: the cell is queued again')
    assert.deepStrictEqual(ctx.enclosedEscapes, [])
  })
  it('own-dug cell in any phase: retired strike cleared, requeued, integrity counts the restore', () => {
    const castle = require('../src/behaviours/castle')
    const cells = [0, 1].map((i) => ({ idx: i, kind: 'stone', x: i, y: 65, z: 7 }))
    const w = new Map(cells.map((c) => [`${c.x},${c.y},${c.z}`, 'stone']))
    const bot = { blockAt: (p) => ({ name: w.get(`${p.x},${p.y},${p.z}`) || 'air' }) }
    const st = { site: { x: 0, y: 64, z: 0 }, rot: 0, phase: 'body', blocked: {} }
    const ctx = {}
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      castle.progress(bot, st, cells, ctx)
      w.delete('1,65,7')
      const bk = `${require('../src/castle').blueprintOf().version}:1`
      st.blocked[bk] = { tries: 1, until: Date.now() + 60000 }
      ctx.ownBreakUntil = Date.now() + 60000
      castle.progress(bot, st, cells, ctx)
      assert.ok(logs.includes('castle own-dug cell=1,65,7 by=ownbreak requeued'), logs.join('\n'))
      assert.equal(st.blocked[bk], undefined, 'stale strike cleared: fresh ladder')
      // struck out while dug: the integrity tick re-arms it, then counts the re-lay
      st.blocked[bk] = { tries: 3, until: 0, retired: true }
      ctx.castleIntegrity.at = 0
      castle.progress(bot, st, cells, ctx)
      assert.ok(!Object.values(st.blocked).some((e) => e && e.retired), JSON.stringify(st.blocked))
      w.set('1,65,7', 'stone')
      ctx.castleIntegrity.at = 0
      castle.progress(bot, st, cells, ctx)
    } finally { console.log = log }
    assert.ok(logs.includes('castle integrity built=2 dug=1 restored=1'), logs.join('\n'))
  })
  it('yard-protected natural dirt is a cheaper doorway than an own wall (prod 13:00 refused:protected)', async () => {
    const { bot, ctx, blocks } = world()
    blocks.set('2,64,8', 'dirt'); blocks.set('2,65,8', 'dirt')
    const { denyReason } = require('../src/behaviours/util')
    assert.equal(denyReason(bot, bot.blockAt({ x: 2, y: 64, z: 8 }), ctx), 'protected', 'work rules keep yard dirt')
    const [first] = enclosed.pickExits(bot, ctx, { x: 3, y: 64, z: 8 })
    assert.deepStrictEqual({ dx: first.dx, dz: first.dz }, { dx: -1, dz: 0 })
    const log = console.log
    console.log = () => {}
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      for (let t = 2000; t < 2006; t++) { enclosed.tick(bot, ctx, t); await flush() }
    } finally { console.log = log }
    assert.ok(!blocks.has('2,64,8') && !blocks.has('2,65,8'), 'dirt doorway dug')
    assert.equal(blocks.get('3,64,7'), 'stone', 'own wall kept')
    assert.equal(ctx.enclosedEscapes, undefined, 'nothing to re-lay')
  })
  it('roofed + scaffold: digs the roof cell over the head, then climbs', async () => {
    const { bot, ctx, blocks } = world()
    for (const [x, z] of [[4, 8], [2, 8], [3, 9]]) blocks.set(`${x},66,${z}`, 'bedrock')
    blocks.set('3,66,8', 'dirt') // roof over the head (yard dirt: work-protected)
    bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
    const goTo = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = (g) => { goTo(g); if (g && Number.isFinite(g.x) && g.y === 66) bot.entity.position = { x: g.x + 0.5, y: g.y, z: g.z + 0.5 } }
    const orig = enclosed.pillar
    enclosed.pillar = (b) => { const y = Math.floor(b.entity.position.y); blocks.set(`3,${y},8`, 'dirt'); b.entity.position = { x: 3.5, y: y + 1, z: 8.5 }; return 'done' }
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      for (let t = 2000; t < 2020 && !logs.some((l) => l.includes('outcome=')); t++) { enclosed.tick(bot, ctx, t); await flush() }
    } finally { console.log = log; enclosed.pillar = orig }
    assert.ok(logs.some((l) => l.startsWith('enclosed escape mode=up broken=0 outcome=out')), logs.join('\n'))
    assert.equal(blocks.get('3,64,7'), 'stone', 'own wall kept')
  })
  it('still stuck after a refusal: re-tries at the cooldown without new noPath targets; recover drops sidestep', () => {
    const { bot, ctx } = world('bedrock')
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      ctx.lastPathStatus = null
      ctx.stuck = true
      enclosed.tick(bot, ctx, 2000) // inside the cooldown
      enclosed.tick(bot, ctx, 1002 + enclosed.WINDOW_MS + 1)
    } finally { console.log = log }
    assert.equal(logs.filter((l) => l === 'enclosed at 3,64,8').length, 2)
    const { RECOVER_MENU } = require('../src/behaviours/recover')
    assert.equal(RECOVER_MENU.sidestep.feasible({ walls: 2 }, ctx), false, 'no shuffle while enclosed')
    assert.equal(RECOVER_MENU.sidestep.feasible({ walls: 2 }, {}), true)
  })
  it('on a tall pillar top (every side a drop): digs down the pillar until it can walk off', async () => {
    // Pillar column x=3,z=8 from y=64 to y=70 over the stone floor (y=63); the bot stands on it at y=71.
    const { bot, ctx, blocks } = world()
    for (const k of ['3,64,7', '3,65,7', '4,64,8', '4,65,8', '2,64,8', '2,65,8', '3,64,9', '3,65,9']) blocks.delete(k)
    for (let y = 64; y <= 70; y++) blocks.set(`3,${y},8`, 'dirt')
    for (let x = -10; x < 17; x++) for (let z = -5; z < 22; z++) blocks.set(`${x},63,${z}`, 'stone') // open ground
    bot.entity.position = { x: 3.5, y: 71, z: 8.5 }
    bot.health = 20
    const dig = bot.dig
    bot.dig = async (b) => { await dig(b); bot.entity.position = { x: 3.5, y: b.position.y, z: 8.5 } } // falls one cell
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      for (let t = 2000; t < 2100 && !logs.some((l) => l.includes('outcome=')); t++) { enclosed.tick(bot, ctx, t); await flush() }
    } finally { console.log = log }
    assert.ok(logs.some((l) => l.startsWith('enclosed escape mode=down') && l.includes('outcome=out')), logs.join('\n'))
    assert.ok(bot.entity.position.y <= 65, 'within a step of the ground')
    assert.equal(blocks.get('3,63,8'), 'stone', 'never dug below the ground once out')
  })

  it('Baritone can descend a pillar but cannot drill through or below a completed castle yard', async t => {
    const before = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
    for (const [y, shelved] of [[64], [20], [67], [62, true], [65, true]]) {
      const { bot, ctx, blocks } = world('bedrock')
      ctx.work = true
      ctx.castle = { ...ctx.castle, phase: 'complete', fleetProject: 'generation-1', blueprintVersion: 3 }
      if (shelved) {
        ctx.step = 'rest'
        ctx.castleShelf = ctx.castle
        ctx.castle = { ...ctx.castle, site: { x: -80, y: 64, z: 0 } }
      }
      bot.entity.position.y = y
      for (let h = y - 4; h < y; h++) blocks.set(`3,${h},8`, 'stone')
      if (shelved && y === 65) blocks.delete('3,63,8')
      const dug = []
      bot.dig = async b => { dug.push(b.position.y) }
      for (let g = 1; g <= 3; g++) {
        bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 })
        enclosed.tick(bot, ctx, 1000 + g)
      }
      await flush()
      assert.deepEqual(dug, y > 65 ? [y - 1] : [], 'feet at ' + y)
    }
  })

  it('does not descend through a missing shared farm cell or its tilled bottom', async () => {
    for (const y of [71, 70.9375]) {
      const { bot, ctx, blocks } = world()
      ctx.farmBuild = { site: { x: -19, y: 72, z: 6 } }
      bot.entity.position.y = y
      for (let h = 63; h <= 70; h++) blocks.set(`3,${h},8`, 'dirt')
      if (y < 71) blocks.set('3,70,8', 'farmland')
      const dug = []
      bot.dig = async b => { dug.push(b.position.y) }
      for (let g = 1; g <= 3; g++) {
        bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 })
        enclosed.tick(bot, ctx, 1000 + g)
      }
      await flush()
      assert.deepEqual(dug, [])
    }
  })

  it('V2 follow cannot tunnel down after losing the player underground', async t => {
    const before = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
    const { bot, ctx, blocks } = world('bedrock')
    ctx.work = false
    ctx.followName = 'owner'
    blocks.set('3,62,8', 'stone')
    for (let g = 1; g <= 3; g++) {
      bot.pathfinder.setGoal({ x: g * 10, y: 67, z: 0 })
      enclosed.tick(bot, ctx, 1000 + g)
    }
    await flush()
    assert.ok(blocks.has('3,63,8'))
  })

  for (const step of ['castlefetch', 'gohome', 'gocastle', 'explore', 'rest', 'tidy', 'farmbuild']) it(step + ' outside the yard cannot dig a shaft below grade', async t => {
    const before = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
    for (const grade of [65, 64, 63, 60, 59]) {
      const { bot, ctx, blocks } = world('bedrock')
      ctx.work = true
      ctx.step = step
      ctx.castle = { phase: 'complete', site: { x: 100, y: grade, z: 90 } }
      if (grade === 63 || grade === 59) blocks.set(grade === 59 ? '3,61,8' : '3,50,8', 'water')
      else blocks.set('3,62,8', 'stone')
      for (let g = 1; g <= 3; g++) {
        bot.pathfinder.setGoal({ x: g * 10, y: 72, z: 0 })
        enclosed.tick(bot, ctx, 1000 + g)
      }
      await flush()
      assert.equal(blocks.has('3,63,8'), grade !== 60)
    }
  })
  it('after restart ordinary V2 fleet castle work refuses a blind shaft while unrelated work retains descent', async t => {
    const before = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
    const self = { by: 'self', self: true }
    for (const [fleet, bring, guarded] of [
      [true, null, true], [false, null, false],
      [true, self, true], [false, self, false],
      [true, { by: 'owner', self: true }, false], [true, { by: 'owner' }, false],
    ]) {
      const { bot, ctx, blocks } = world()
      ctx.work = true
      ctx.bring = bring
      ctx.castle = { site: { x: 100, y: 64, z: 90 }, phase: 'prep', fleetProject: fleet ? 'generation-1' : null }
      bot.entity.position = { x: 3.5, y: 71, z: 8.5 }
      for (let y = 63; y <= 70; y++) blocks.set(`3,${y},8`, 'stone')
      const dug = []
      bot.dig = async b => { dug.push(b.position.y) }
      for (let g = 1; g <= 3; g++) {
        bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 })
        enclosed.tick(bot, ctx, 1000 + g)
      }
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(dug, guarded ? [] : [70])
    }
  })
  it('fleet self-resupply resumes pickup after exhausting a roofed doorway without digging down', async t => {
    const before = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
    const bring = require('../src/behaviours/bring')
    const { bot, ctx, blocks } = world()
    ctx.work = true
    ctx.castle = { site: { x: 100, y: 64, z: 90 }, phase: 'prep', fleetProject: 'generation-1' }
    // llm-orders.js autonomous acquire and bring.js pickup phase.
    ctx.bring = { kind: 'block', name: 'stone', drop: 'cobblestone', want: 4, have: 2,
      by: 'self', self: true, phase: 'pickup', pos: { x: 3, y: 64, z: 8 } }
    blocks.set('3,62,8', 'stone') // a safe first descent if the guard is missing
    for (const z of [6, 7, 8]) blocks.set(`3,66,${z}`, 'bedrock')
    for (const y of [64, 65]) blocks.set(`3,${y},6`, 'stone')
    // bridge/inventory.js items() exposes the latest stack counts.
    let count = 2
    bot.inventory = { items: () => [{ name: 'cobblestone', count }] }
    const dig = bot.dig
    bot.dig = async block => {
      await dig(block)
      if (block.name === 'stone' && block.position.z === 7) count++ // collect adjacent drops
    }
    for (let g = 1; g <= 3; g++) {
      bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 })
      enclosed.tick(bot, ctx, 1000 + g)
    }
    await flush()
    let now = 1004
    while (now < 1020 && enclosed.tick(bot, ctx, now++)) await flush()
    assert.ok(now < 1020, 'enclosed yielded the body')
    assert.ok(!blocks.has('3,65,6'), 'tried the second doorway layer')
    assert.equal(blocks.get('3,63,8'), 'stone')
    await bring(bot, ctx)
    assert.equal(ctx.lastGoalKey, 'bring-pickup:3,64,8')
    for (let i = 0; i < 2; i++) {
      assert.equal(enclosed.tick(bot, ctx, now++), false)
      await bring(bot, ctx)
    }
    assert.equal(ctx.bringEnd?.outcome, 'done')
  })
  it('never descends into lava or a lethal fall; logs the 3x3x3 cage after repeated refusals', () => {
    const { bot, ctx, blocks } = world('bedrock')
    blocks.set('3,63,8', 'dirt'); blocks.set('3,62,8', 'lava')
    for (const [x, z] of [[4, 8], [2, 8], [3, 9]]) blocks.set(`${x},66,${z}`, 'bedrock')
    const logs = []
    const log = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (let r = 0; r < 3; r++) for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10 + r * 100, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + r * 70000 + i) }
    } finally { console.log = log }
    assert.equal(blocks.get('3,63,8'), 'dirt')
    assert.ok(logs.some((l) => l.includes('no descent (lava)')), logs.join('\n'))
    assert.equal(logs.filter((l) => l.startsWith('enclosed cage at 3,64,8: y-1=[')).length, 1)
  })
  it('a room with a wooden door is not enclosed: nothing broken (prod 2026-11-18 bot3 own planks re-laid 10x)', () => {
    const { bot, ctx, blocks } = world('oak_door')
    for (let z = 4; z < 40; z++) for (let x = 0; x < 8; x++) blocks.set(`${x},63,${z}`, 'stone')
    for (let z = 0; z < 4; z++) for (let x = 0; x < 8; x++) blocks.set(`${x},63,${z}`, 'stone')
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      for (const [i, g] of [[0, 1], [1, 2], [2, 3]]) { bot.pathfinder.setGoal({ x: g * 10, y: 64, z: 0 }); enclosed.tick(bot, ctx, 1000 + i) }
      assert.ok(logs.includes('enclosed skip at 3,64,8: walkable exit'), logs.join('\n'))
      assert.ok(!logs.includes('enclosed at 3,64,8'))
      assert.equal(blocks.get('3,64,7'), 'oak_door')
    } finally { console.log = orig }
  })
  it('an own cell dug and re-laid 3 times refuses the 4th stuck dig (prod bot3 stair dug 18x)', () => {
    const { bot, ctx } = world()
    ctx.recovery = { action: 'dig_through' }
    ctx.enclosedUntil = Date.now() + 60000
    const orig = console.log
    console.log = () => {}
    try {
      const wall = bot.blockAt({ x: 3, y: 65, z: 7 })
      for (let i = 0; i < 3; i++) assert.equal(enclosed.stuckDeny(bot, ctx, wall), null)
      assert.equal(enclosed.stuckDeny(bot, ctx, wall), 'relooped')
    } finally { console.log = orig }
  })
  it('recover menu asks the deny predicates; K failed escapes in place escalate to enclosed (prod bot3/bot4 2026-11-19)', () => {
    const recover = require('../src/behaviours/recover')
    const { bot, ctx } = world()
    bot.inventory = { items: () => [{ name: 'iron_pickaxe', count: 1 }] }
    ctx.recovery = {}
    ctx.stuck = { by: 'nopath', goal: { x: 3.5, y: 64, z: 0.5 } } // north, through the own wall
    const logs = []
    const orig = console.log
    console.log = (m) => logs.push(String(m))
    try {
      let facts = recover.recoverFacts(bot, ctx, null, null)
      assert.equal(facts.throughBlocked, true)
      assert.equal(facts.throughDeny, 'own-walkable')
      assert.equal(recover.RECOVER_MENU.dig_through.feasible(facts, ctx), false, 'a refused dig is never offered')
      const bp = bot.entity.position
      for (let i = 1; i < recover.DEAD_END_FAILS; i++) recover.noteDeadEnd(ctx, bp, 'sidestep', 'failed:no-progress')
      assert.ok(!(ctx.enclosedUntil > Date.now()))
      recover.noteDeadEnd(ctx, bp, 'sidestep', 'failed:no-progress')
      assert.ok(ctx.enclosedUntil > Date.now(), 'escalated')
      assert.ok(logs.some((l) => /^recover dead-end action=sidestep why=no-progress fails=4 /.test(l)), logs.join('\n'))
      facts = recover.recoverFacts(bot, ctx, null, null)
      assert.equal(facts.throughDeny, null)
      assert.equal(facts.pillarDeny, null, 'enclosed lifts the yard pillar guard')
      assert.equal(recover.RECOVER_MENU.dig_through.feasible(facts, ctx), true, 'enclosed: own wall is the last resort')
      assert.equal(recover.RECOVER_MENU.sidestep.feasible(facts, ctx), false)
    } finally { console.log = orig }
  })
})

describe('enclosed quarry-return release (h0lo.40: 216 ticks enclosed, no action)', () => {
  it('a resume that holds the body 60 s without motion retires the saved return', () => {
    const { bot, ctx } = world()
    ctx.lastPathStatus = 'none'
    ctx.castle.quarryEntrance = { x: 0, y: 40, z: 0 }
    const origLog = console.log
    const logs = []
    let retired = 0
    const retire = (b, c) => { retired++; delete c.castle.quarryEntrance }
    console.log = (m) => logs.push(String(m))
    try {
      const resume = () => true
      for (let t = 1000; t < 61000; t += 1000) assert.equal(enclosed.tick(bot, ctx, t, resume, false, retire), true)
      assert.equal(enclosed.tick(bot, ctx, 61000, resume, false, retire), false)
      assert.equal(retired, 1)
      assert.equal(ctx.castle.quarryEntrance, undefined)
      assert.ok(logs.some((l) => /quarry return stalled 60s/.test(l)))
      // a gap (pause) restarts the clock
      ctx.castle.quarryEntrance = { x: 0, y: 40, z: 0 }
      assert.equal(enclosed.tick(bot, ctx, 70000, resume, false, retire), true)
      assert.equal(enclosed.tick(bot, ctx, 140000, resume, false, retire), true)
      assert.equal(retired, 1)
    } finally { console.log = origLog }
  })
})

it('completed fleet castle keeps its door and wall after four failed hops, but an actual cage still opens', async () => {
  const { bot, ctx, blocks } = world('andesite')
  const recover = require('../src/behaviours/recover')
  Object.assign(ctx.castle, { phase: 'complete', fleetProject: true })
  ctx.step = 'castle'
  ctx.ownBreakUntil = Date.now() + 60000
  ctx.recovery = { action: 'dig_through' }
  const wall = bot.blockAt({ x: 3, y: 65, z: 7 })
  for (let i = 0; i < recover.DEAD_END_FAILS; i++) recover.noteDeadEnd(ctx, bot.entity.position, 'hop_step', 'failed:head-blocked')
  assert.ok(!ctx.enclosedUntil)
  for (const b of [wall, { ...wall, name: 'oak_door' }]) {
    assert.equal(enclosed.stuckCost(bot, ctx, b), Infinity)
    assert.equal(enclosed.stuckDeny(bot, ctx, b, true), 'protected')
  }
  for (let i = 1; i <= 3; i++) {
    bot.pathfinder.setGoal({ x: i * 50, y: 64, z: 0 })
    enclosed.tick(bot, ctx, i * 1000)
  }
  assert.ok(ctx.enclosedUntil > Date.now())
  for (let i = 0; i < 4; i++) { enclosed.tick(bot, ctx, 5000 + i); await flush() }
  assert.ok(!blocks.has('3,65,7'))
})

describe('flat hands stalled exits back to work recovery', () => {
  function trap(bot, ctx) {
    for (let i = 1; i <= 3; i++) {
      bot.pathfinder.setGoal({ x: i * 10, y: 64, z: 0 })
      enclosed.tick(bot, ctx, 1000 + i)
    }
  }

  it('straddling a dug hole releases after ten seconds, never mid-fall or with another cut', async () => {
    const { bot, ctx, blocks } = world()
    ctx.flat = { phase: 'fill' }
    bot.entity.position = { x: 3.2, y: 71, z: 8.2 }
    for (let y = 64; y <= 70; y++) blocks.set(`3,${y},8`, 'cobblestone')
    trap(bot, ctx)
    await flush()
    assert.ok(!blocks.has('3,70,8'))
    assert.equal(enclosed.tick(bot, ctx, 2000), true)
    assert.equal(enclosed.tick(bot, ctx, 11999), true)
    bot.entity.onGround = false
    assert.equal(enclosed.tick(bot, ctx, 12000), true)
    bot.entity.onGround = true
    bot.entity.position.x = 4.1
    blocks.set('4,70,8', 'cobblestone')
    assert.equal(enclosed.tick(bot, ctx, 13000), true)
    assert.equal(enclosed.tick(bot, ctx, 23000), false)
    assert.equal(blocks.get('4,70,8'), 'cobblestone')
    assert.equal(ctx.enclosedUntil, 0)
    assert.equal(enclosed.tick(bot, ctx, 24000), false)
    assert.equal(blocks.get('3,69,8'), 'cobblestone')
  })

  for (const mode of ['fresh', 'changed', 'resume', 'walk', 'swim', 'swim-changed', 'swim-preempted']) it('steps off a stuck pillar onto adjacent farmland only while intact: ' + mode, async t => {
    const { bot, ctx, blocks } = world()
    for (const key of ['4,64,8', '2,64,8', '3,64,7', '3,64,9']) {
      blocks.set(key, 'bedrock')
      if (key !== '4,64,8') for (let y = 65; y <= 71; y++) blocks.set(key.replace('64', String(y)), 'bedrock')
    }
    blocks.set('4,64,8', 'farmland')
    blocks.set('4,65,8', 'wheat')
    const at = bot.blockAt
    bot.blockAt = p => at(p).name === 'wheat' ? { ...at(p), boundingBox: 'empty' } : at(p)
    bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
    t.mock.method(enclosed, 'pillar', () => {
      if (mode.startsWith('swim')) {
        ctx.recovery.st = { timerArmed: true }
        if (mode === 'swim-preempted') bot.pathfinder.setGoal({ x: 99 })
        return 'failed:no-apex'
      }
      blocks.set('3,64,8', 'dirt')
      bot.entity.position.y++
      return 'done'
    })
    const swim = mode.startsWith('swim')
    if (swim) {
      blocks.set('3,64,8', 'water')
      bot.entity.position.y = 64.4
      bot.entity.onGround = false
      bot.entity.isInWater = true
    }
    bot.lookAt = async () => { if (mode.endsWith('changed')) blocks.delete('4,64,8') }
    if (mode === 'resume') {
      blocks.set('3,64,8', 'dirt')
      bot.entity.position.y++
      ctx.litter = [{ x: 3, y: 64, z: 8, name: 'dirt', reason: 'pillar_up' }]
    }
    const keys = []
    bot.setControlState = (k, on) => {
      keys.push([k, on])
      if (k === 'forward' && on) bot.entity.position = { x: 4.5, y: 64.9375, z: 8.5 }
    }
    trap(bot, ctx)
    if (!swim) enclosed.tick(bot, ctx, 2000)
    if (swim) {
      assert.ok(!ctx.recovery?.st)
      if (mode === 'swim-preempted') assert.equal(bot.pathfinder.goal.x, 99)
      await flush()
      assert.deepEqual(keys, mode === 'swim' ? [['jump', true], ['forward', true], ['forward', false], ['jump', false]] : [])
      assert.equal(blocks.get('4,65,8'), 'wheat')
      assert.equal(blocks.get('3,64,8'), 'water')
      return
    }
    assert.equal(bot.pathfinder.goal.x, 4)
    if (mode === 'walk') {
      bot.entity.position = { x: 4.5, y: 64.9375, z: 8.5 }
      assert.equal(enclosed.tick(bot, ctx, 3000), false)
      assert.equal(bot.entity.position.y, 64.9375)
      assert.deepEqual(keys, [])
      return
    }
    enclosed.tick(bot, ctx, 12000)
    await flush()
    assert.deepEqual(keys, mode === 'changed' ? [] : [['sneak', true], ['forward', true], ['forward', false], ['sneak', false]])
    assert.equal(enclosed.tick(bot, ctx, 13000), false)
    assert.equal(blocks.get('4,65,8'), 'wheat')
    assert.equal(blocks.get('3,64,8'), 'dirt')
  })

  it('steps onto the solid rim instead of the adjacent wheat bed', t => {
    const { bot, ctx, blocks } = world()
    blocks.set('4,65,8', 'farmland')
    blocks.set('4,66,8', 'wheat')
    const at = bot.blockAt
    bot.blockAt = p => p.y === 66 && p.x === 4 && p.z === 8 ? { ...at(p), boundingBox: 'empty' } : at(p)
    bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
    t.mock.method(enclosed, 'pillar', () => { bot.entity.position.y++; return 'done' })
    trap(bot, ctx)
    enclosed.tick(bot, ctx, 2000)
    enclosed.tick(bot, ctx, 3000)
    assert.equal(bot.pathfinder.goal.x, 2)
    assert.equal(blocks.get('4,66,8'), 'wheat')
  })

  for (const [active, status, release] of [[true, 'success', true], [false, 'success', false], [false, 'noPath', true]]) {
    it('bounds a rejected pillar exit active=' + active + ' status=' + status, t => {
      const { bot, ctx, blocks } = world()
      ctx.flat = { phase: 'fill', parked: !active }
      bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
      t.mock.method(enclosed, 'pillar', () => {
        bot.entity.position.y++
        return 'done'
      })
      trap(bot, ctx)
      enclosed.tick(bot, ctx, 2000)
      assert.equal(enclosed.tick(bot, ctx, 3000), true)
      assert.equal(bot.pathfinder.goal.y, 66)
      ctx.lastPathStatus = status
      assert.equal(enclosed.tick(bot, ctx, 12999), true)
      assert.equal(enclosed.tick(bot, ctx, 13000), !release)
      assert.equal(!!ctx.recovery, !release)
      assert.equal(!!ctx.enclosedUntil, !release)
      assert.equal(!!bot.pathfinder.goal, !release)
      assert.equal(blocks.get('3,64,7'), 'stone')
    })
  }
})

it('two breath cycles in a flooded pocket open one roofed bank without a path goal', async () => {
  const { bot, ctx, blocks } = world()
  ctx.lastPathStatus = null
  blocks.set('3,64,8', 'water')
  blocks.set('3,66,7', 'stone')
  blocks.delete('3,65,7')
  ctx.breathCoolUntil = 5000
  assert.equal(enclosed.tick(bot, ctx, 1000), false)
  assert.equal(enclosed.tick(bot, ctx, 2000), false)
  ctx.breathCoolUntil = 49000
  assert.equal(enclosed.tick(bot, ctx, 45000), true)
  await flush()
  assert.ok(!blocks.has('3,64,7'))
  blocks.set('3,64,7', 'water')
  assert.equal(enclosed.tick(bot, ctx, 46000), true)
  assert.equal(bot.pathfinder.goal.z, 7)
  bot.entity.position.z = 7.5
  assert.equal(enclosed.tick(bot, ctx, 47000), false)
  assert.equal(blocks.get('3,66,7'), 'stone')
  assert.equal(blocks.get('3,63,8'), 'stone')
})

for (const mode of ['wet', 'high', 'dry', 'deep', 'changed', 'preempted']) it('water edge next to level wheat: ' + mode, async () => {
  const { bot, ctx, blocks } = world('bedrock')
  blocks.delete('3,63,8')
  if (mode !== 'deep') blocks.set('3,61,8', 'water')
  blocks.set('3,64,7', 'water')
  blocks.set('3,63,9', 'farmland')
  blocks.set('3,64,9', 'wheat')
  blocks.delete('3,65,9')
  const at = bot.blockAt
  bot.blockAt = p => at(p).name === 'wheat' ? { ...at(p), boundingBox: 'empty' } : at(p)
  bot.entity.position = { x: 3.3, y: mode === 'high' ? 64.7 : 64.4, z: 8.1 }
  bot.entity.isInWater = mode !== 'dry'
  bot.entity.onGround = false
  const keys = []
  bot.lookAt = async () => {
    if (mode === 'changed') blocks.delete('3,63,9')
    if (mode === 'preempted') bot.pathfinder.setGoal({ x: 99 })
  }
  bot.setControlState = (key, on) => {
    keys.push([key, on])
    if (on) bot.entity.position.z = 9.2
  }
  for (let i = 1; i <= 3; i++) {
    bot.pathfinder.setGoal({ x: i * 10, y: 64, z: 0 })
    enclosed.tick(bot, ctx, 1000 + i)
  }
  await flush()
  assert.deepEqual(keys, mode === 'wet' ? [['forward', true], ['forward', false]] : [])
  assert.equal(blocks.get('3,64,9'), 'wheat')
})

it('a fresh escape gets time to finish before the old stall clock can preempt it', async t => {
  const { bot, ctx } = world()
  const task = require('../src/task')
  const before = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (before == null) delete process.env.BOT_BODY; else process.env.BOT_BODY = before })
  ctx.work = true
  ctx.brain = {}
  ctx.step = 'rest'
  const now = Date.now()
  task.genericTick(bot, ctx, now - 90000)
  for (let i = 0; i < 3; i++) {
    bot.pathfinder.setGoal({ x: i * 10, y: 64, z: 0 })
    enclosed.tick(bot, ctx, now + i)
  }
  assert.ok(ctx.enclosedUntil > now)
  ctx.stallGen.pending = 7
  assert.equal(task.genericTick(bot, ctx, now + 1000), true)
  assert.equal(ctx.stallGen.pending, null, 'old answer cannot cancel the new escape')
  await flush()
  ctx.stallGen.pending = 8
  task.genericTick(bot, ctx, now + 16000)
  assert.equal(ctx.stallGen.pending, 8, 'an unchanged episode cannot suppress the chooser indefinitely')
})

it('walks out from under a fence and restores the two exact escape blocks underfoot', async t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_BODY
    else process.env.BOT_BODY = prior
  })
  const { bot, ctx, blocks } = world()
  bot.game = { dimension: 'overworld' }
  ctx.castleShelf = { phase: 'complete', site: { x: 0, y: 66, z: 0 } }
  blocks.set('3,66,8', 'oak_fence')
  blocks.set('3,63,7', 'cobblestone')
  for (const y of [64, 65]) blocks.delete(`3,${y},7`)
  const names = ['deepslate_tiles', 'diorite']
  ctx.scars = names.map((name, i) => ({ x: 3, y: 64 + i, z: 7, cause: 'escape', dim: 'overworld', name }))
  bot.inventory = { items: () => ['dirt', ...names].map(name => ({ name, count: 1 })) }
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async (ref, face, { canPlace }) => {
    bot.players = { visitor: { entity: { position: { x: 3, y: ref.position.y + 1, z: 7 } } } }
    assert.equal(canPlace(), false)
    bot.players = {}
    if (canPlace()) blocks.set(`3,${ref.position.y + face.y},7`, bot.heldItem.name)
  }
  let now = Date.now()
  const tick = () => enclosed.tick(bot, ctx, ++now)
  for (let x = 20; x < 23; x++) {
    bot.pathfinder.setGoal({ x, y: 66, z: 9 })
    tick()
  }
  assert.equal(bot.pathfinder.goal?.z, 7)
  const p = bot.entity.position
  p.z = 7.7 // still overlapping the neighbouring fence's jump margin
  bot.registry = { blocksByName: { air: { defaultState: 0 } } }
  const read = bot.blockAt
  bot.blockAt = pos => {
    const b = read(pos)
    return { ...b, stateId: b.name === 'air' ? 0 : 1 }
  }
  bot.lookAt = async () => {}
  bot.setControlState = (key, on) => { if (key === 'forward' && on) p.z = 7.5 }
  tick()
  assert.ok(!ctx.recovery)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(p.z, 7.5)
  tick()
  for (const name of names) {
    assert.equal(ctx.recovery?.exactFill?.name, name)
    tick()
    ctx.recovery.st.phase = 'place'
    p.y++
    tick()
    await flush()
    assert.equal(blocks.get(`3,${p.y - 1},7`), name)
    tick()
  }
  assert.equal(ctx.recovery, null)
  assert.equal(blocks.get('3,66,8'), 'oak_fence')
})

it('lighthouse prep exits up the last stair before raising the fill beside its feet', () => {
  const { bot, blocks } = world()
  for (let z = -10; z < 8; z++) {
    blocks.set(`3,64,${z}`, 'grass_block')
    if (z < 7) blocks.set(`3,65,${z}`, 'dirt')
    else blocks.delete('3,65,7')
  }
  for (const x of [2, 4]) for (const y of [64, 65, 66]) blocks.set(`${x},${y},7`, 'stone')
  const fill = { x: 3, y: 65, z: 7 }
  assert.deepStrictEqual(enclosed.trapsSelf(bot, fill), { x: 3, y: 66, z: 6 })
  blocks.set('3,66,8', 'stone')
  assert.equal(enclosed.trapsSelf(bot, fill), null, 'a low roof already blocks the jump')
})

it('three different prep placements with noPath count as distinct routes from a sealed pit', () => {
  const { bot, ctx } = world()
  const { goals } = require('mineflayer-pathfinder')
  const Vec3 = require('vec3')
  ctx.step = 'castle'
  ctx.castle.phase = 'prep'
  const fail = x => {
    bot.pathfinder.setGoal(new goals.GoalPlaceBlock(new Vec3(x, 66, 9), { getBlock: () => null }, {}))
    return enclosed.tick(bot, ctx, 1000 + x)
  }
  assert.equal(fail(10), false)
  assert.equal(fail(10), false)
  assert.equal(fail(11), false)
  assert.equal(fail(12), true)
  assert.ok(ctx.enclosedUntil)
})

it('7q4o: open a step onto the gallery without dropping the crew or leaving the dig guard open', async () => {
  const { bot, ctx, blocks } = world()
  blocks.clear()
  Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
  bot.entity.position = { x: 191.5, y: 68, z: 23.5 }
  blocks.set('191,67,23', 'oak_planks')
  for (let y = 68; y <= 71; y++) blocks.set('191,' + y + ',22', 'cobblestone')
  for (const key of ['190,69,23', '192,69,23', '191,69,24']) blocks.set(key, 'oak_planks')
  blocks.set('192,69,22', 'cobblestone')
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  for (let i = 0; i < 9; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
    enclosed.tick(bot, ctx, 1000 + i)
    await flush()
  }
  assert.deepEqual(ctx.enclosedEscapes?.map(b => b.y), [69, 70, 71])
  assert.equal(blocks.get('191,67,23'), 'oak_planks')
  assert.equal(blocks.get('191,68,22'), 'cobblestone')
  await assert.rejects(bot.dig(bot.blockAt({ x: 191, y: 68, z: 22 })), /protected/)
  assert.equal(bot.pathfinder.goal.y, 70)
})

it('lh67: step from torch scaffold onto Gothic wall and queue only the cap for repair', async () => {
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
  ctx.step = 'castle'
  bot.entity.position = { x: 176.6, y: 74, z: 21.3 }
  blocks.set('176,73,21', 'dirt')
  blocks.set('176,74,21', 'torch')
  blocks.set('176,74,22', 'tuff')
  blocks.set('176,75,22', 'andesite')
  blocks.set('177,75,22', 'andesite')
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  for (let i = 0; i < 6; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
    enclosed.tick(bot, ctx, Date.now() + i)
    await flush()
  }
  assert.deepEqual(ctx.enclosedEscapes, [{ x: 176, y: 75, z: 22, name: 'andesite' }])
  assert.equal(bot.pathfinder.goal.y, 76)
  assert.equal(blocks.get('176,74,22'), 'tuff')
  await assert.rejects(bot.dig(bot.blockAt({ x: 176, y: 74, z: 22 })), /protected/)
})

it('rjci: a full prep pack can escape after three blocked bank walks', () => {
  const { bot, ctx } = world()
  ctx.step = 'stockpile'
  ctx.capacityBank = { hold: { prepFull: true } }
  const attempt = (x, now) => {
    const goal = { x, y: 64, z: 31 }
    bot.pathfinder.setGoal(goal)
    ctx.capacityBank.goal = goal
    return enclosed.blockedPrepBank(bot, ctx) && enclosed.tick(bot, ctx, now)
  }
  ctx.lastPathStatus = 'success'
  assert.equal(attempt(140, 500), false)
  assert.equal(enclosed.blockedPrepBank(bot, ctx), false)
  ctx.lastPathStatus = 'noPath'
  bot.pathfinder.setGoal({ x: 150, y: 64, z: 31 })
  assert.equal(enclosed.blockedPrepBank(bot, ctx), false)
  assert.equal(attempt(141, 1000), false)
  assert.equal(attempt(141, 2000), false)
  assert.equal(attempt(142, 3000), false)
  assert.equal(attempt(143, 4000), true)
  ctx.capacityBank.hold.prepFull = false
  assert.equal(enclosed.blockedPrepBank(bot, ctx), false)
})

it('lh67: step from Y77 torch on tuff onto Gothic wall and queue only the cap for repair', async () => {
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
  ctx.step = 'castle'
  bot.entity.position = { x: 197.6, y: 77, z: 21.3 }
  blocks.set('197,76,21', 'tuff')
  blocks.set('197,77,21', 'torch')
  blocks.set('197,77,22', 'cobblestone')
  blocks.set('197,78,22', 'tuff')
  blocks.set('198,78,22', 'tuff')
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  for (let i = 0; i < 6; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
    enclosed.tick(bot, ctx, Date.now() + i)
    await flush()
  }
  assert.deepEqual(ctx.enclosedEscapes, [{ x: 197, y: 78, z: 22, name: 'tuff' }])
  assert.equal(bot.pathfinder.goal.y, 79)
  assert.equal(blocks.get('197,77,22'), 'cobblestone')
  await assert.rejects(bot.dig(bot.blockAt({ x: 197, y: 77, z: 22 })), /protected/)
})

for (const transient of [true, false]) it('lh67: retry one failed fleet prep pillar placement before the doorway, transient=' + transient, t => {
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { fleetProject: true, phase: 'prep', blueprintVersion: 200006 })
  ctx.step = 'castle'
  for (const [x, z] of [[4, 8], [2, 8], [3, 9]]) blocks.set(`${x},66,${z}`, 'bedrock')
  bot.inventory = { items: () => [{ name: 'dirt', count: 8 }] }
  let calls = 0
  t.mock.method(enclosed, 'pillar', () => {
    if (++calls === 1) {
      ctx.recovery.st = { placeError: true }
      return 'failed:place-error'
    }
    assert.strictEqual(ctx.recovery.st, null)
    if (!transient) return 'failed:place-error'
    bot.entity.position.y += 2
    return 'done'
  })
  for (let i = 0; i < 3; i++) {
    bot.pathfinder.setGoal({ x: 10 * (i + 1), y: 64, z: 0 })
    enclosed.tick(bot, ctx, 1000 + i)
  }
  for (let i = 2; i < 9; i++) enclosed.tick(bot, ctx, i * 1000)
  assert.equal(calls, 2)
  if (transient) assert.equal(bot.pathfinder.goal.y, 66)
})

it('pbpw: leave the upper birch stair through two repairable caps onto the nave floor', async () => {
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
  ctx.step = 'castle'
  bot.entity.position = { x: 177.5, y: 79, z: 54.6 }
  blocks.set('177,78,54', 'birch_stairs')
  blocks.set('178,79,54', 'tuff')
  blocks.set('178,80,54', 'andesite')
  blocks.set('178,81,54', 'andesite')
  blocks.set('179,79,54', 'birch_planks')
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  for (let i = 0; i < 7; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
    enclosed.tick(bot, ctx, Date.now() + i)
    await flush()
  }
  assert.deepEqual(ctx.enclosedEscapes?.map(b => b.y), [80, 81])
  assert.equal(blocks.get('178,79,54'), 'tuff')
  assert.equal(bot.pathfinder.goal.x, 179)
  assert.equal(bot.pathfinder.goal.y, 80)
  bot.entity.position = { x: 179.5, y: 80, z: 54.5 }
  assert.equal(enclosed.tick(bot, ctx, Date.now() + 10), false)
  assert.equal(bot.pathfinder.goal, null)
})

it('57c8: exit the dirt lift onto the Gothic parapet and restore the andesite cap', async () => {
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
  ctx.step = 'castle'
  bot.entity.position = { x: 165.5, y: 81, z: 51.2 }
  blocks.set('165,80,51', 'dirt')
  blocks.set('164,81,51', 'tuff')
  blocks.set('164,82,51', 'andesite')
  blocks.set('164,82,52', 'tuff')
  require('../src/behaviours/util').installDigGuard(bot, ctx)
  for (let i = 0; i < 6; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
    enclosed.tick(bot, ctx, Date.now() + i)
    await flush()
  }
  assert.deepEqual(ctx.enclosedEscapes, [{ x: 164, y: 82, z: 51, name: 'andesite' }])
  assert.equal(bot.pathfinder.goal.y, 83)
  assert.equal(blocks.get('164,81,51'), 'tuff')
})

it('gdcr: leave the Gothic ledge through a guarded doorway only with a safe landing', async () => {
  for (const landing of ['oak_planks', 'air']) {
    const { bot, ctx, blocks } = world()
    Object.assign(ctx.castle, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: true, phase: 'prep' })
    ctx.step = 'castle'
    bot.entity.position = { x: 169.5, y: 76, z: 21.5 }
    blocks.set('169,75,21', 'tuff')
    blocks.set('169,75,22', 'andesite')
    blocks.set('169,76,22', 'cobblestone')
    blocks.set('169,77,22', 'andesite')
    blocks.set('169,78,22', 'tuff')
    blocks.set('169,74,23', landing)
    require('../src/behaviours/util').installDigGuard(bot, ctx)
    for (let i = 0; i < 7; i++) {
      if (i < 3) bot.pathfinder.setGoal({ x: i, y: 64, z: 50 })
      enclosed.tick(bot, ctx, Date.now() + i)
      await flush()
    }
    assert.equal(blocks.get('169,75,22'), 'andesite')
    assert.equal(blocks.get('169,78,22'), 'tuff')
    if (landing === 'air') assert.equal(blocks.get('169,76,22'), 'cobblestone')
    else {
      assert.deepEqual(ctx.enclosedEscapes, [{ x: 169, y: 76, z: 22, name: 'cobblestone' }, { x: 169, y: 77, z: 22, name: 'andesite' }])
      assert.equal(bot.pathfinder.goal.y, 75)
    }
  }
})

describe('Gothic scaffold descent (8oof)', () => {
  for (const cap of ['dirt', 'stone', 'air']) it('checks descent clearance under ' + cap, async () => {
    const { bot, ctx, blocks } = world()
    blocks.clear()
    Object.assign(ctx.castle, { fleetProject: 23, phase: 'prep', blueprintVersion: 200006, site: { x: 143, y: 64, z: -13 }, rot: 1 })
    ctx.step = 'castle'
    bot.entity.position = new (require('vec3'))(162.5, 86, 46.5)
    blocks.set('162,85,46', 'cobblestone')
    blocks.set('162,85,45', 'dirt')
    blocks.set('163,87,45', cap)
    blocks.set('163,88,45', 'dirt'); blocks.set('163,89,45', 'dirt')
    for (let z = 45; z > 23; z--) blocks.set('163,84,' + z, 'dirt')
    const cuts = []
    bot.dig = async b => { cuts.push(b.name); blocks.delete('163,87,45') }
    for (let i = 1; i <= 3; i++) {
      bot.pathfinder.setGoal({ x: i, y: 103, z: 43 })
      enclosed.tick(bot, ctx, 1000 + i)
    }
    await flush()
    assert.deepEqual(cuts, cap === 'dirt' ? ['dirt'] : [])
    if (cap === 'dirt') {
      enclosed.tick(bot, ctx, 2000)
      const { x, y, z } = bot.pathfinder.goal
      assert.deepEqual([x, y, z], [163, 85, 45])
    }
  })
})

for (const mode of ['clear', 'roof', 'miss', 'persistent', 'protected', 'guard', 'rest']) it('Gothic trench climb onto a hollow grass rim ' + mode, t => {
  const roof = mode === 'roof'
  const { bot, ctx, blocks } = world()
  Object.assign(ctx.castle, { fleetProject: true, phase: 'complete', blueprintVersion: 200006 })
  blocks.clear()
  blocks.set('3,63,8', 'grass_block')
  blocks.set('4,65,8', 'grass_block')
  if (roof) blocks.set('3,66,8', 'dirt')
  const dig = t.mock.method(bot, 'dig')
  bot.inventory = { items: () => [{ name: 'dirt', count: 33 }] }
  ctx.step = mode === 'rest' ? 'rest' : 'castle'
  let calls = 0
  t.mock.method(enclosed, 'pillar', () => {
    calls++
    if (mode === 'protected') return 'failed:place-protected'
    if (mode === 'persistent' || mode === 'guard' || (['miss', 'rest'].includes(mode) && calls === 1)) {
      ctx.recovery.st = { placeError: true, placeErr: mode === 'guard' ? 'guard refused' : 'timeout' }
      return 'failed:place-error'
    }
    if (mode === 'miss' && calls === 2) assert.equal(ctx.recovery.st, null)
    bot.entity.position.y++
    return 'done'
  })
  for (let i = 0; i < 7; i++) {
    if (i < 3) bot.pathfinder.setGoal({ x: i * 10, y: 64, z: 50 })
    enclosed.tick(bot, ctx, 1000 + i)
  }
  if (['persistent', 'protected', 'guard'].includes(mode)) {
    assert.equal(calls, mode === 'persistent' ? 2 : 1)
    assert.equal(dig.mock.callCount(), 0)
    return
  }
  if (roof) {
    assert.equal(dig.mock.callCount(), 0)
    assert.equal(bot.entity.position.y, 64)
    return
  }
  const g = bot.pathfinder.goal
  assert.deepStrictEqual([g.x, g.y, g.z], [4, 66, 8])
  assert.equal(blocks.get('4,65,8'), 'grass_block')
})
