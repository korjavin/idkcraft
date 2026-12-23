'use strict'

// Castle upkeep on a tall castle (owner 2026-11-17, prod bot3: nothing above
// y73 was ever swept): a litter column clears top-down from its own top, and
// a target the body cannot get closer to retires so the next one is picked.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const blueprint = require('../src/castle')
const castle = require('../src/behaviours/castle')

const SITE = { x: 100, y: 64, z: 200 }
const V = 2
const own = (extra) => ({ site: { ...SITE }, rot: 0, blueprintVersion: V, phase: 'complete', blocked: {}, ...extra })
const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
const LAID = { stone: 'cobblestone', planks: 'oak_planks', frame: 'oak_log', fence: 'oak_fence', door: 'oak_door', torch: 'torch', chest: 'chest' }
const DECOR_LAID = { pane: 'glass_pane', banner: 'white_wall_banner', gate: 'oak_fence_gate', bookshelf: 'bookshelf', enchanting_table: 'enchanting_table', blast_furnace: 'blast_furnace', fence: 'oak_fence' }
function painted() {
  const cells = new Map()
  for (const c of blueprint.absPlan(SITE, 0, V).cells) cells.set(key(c.x, c.y, c.z), blueprint.isPlaceTarget(c.kind) ? LAID[c.kind] : 'air')
  for (const c of blueprint.decorPlan(SITE, 0, V).cells) if (DECOR_LAID[c.kind]) cells.set(key(c.x, c.y, c.z), DECOR_LAID[c.kind])
  return cells
}
function worldBot(cells, pos) {
  return {
    entity: { position: new Vec3(pos.x, pos.y, pos.z) },
    inventory: { items: () => [{ name: 'dirt', count: 64 }] },
    players: {},
    pathfinder: { goal: null, setGoal(g) { this.goal = g }, isMoving: () => false, stop() {} },
    setControlState() {},
    clearControlStates() {},
    chat() {},
    equip: async () => {},
    blockAt(p) {
      const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
      const k = key(x, y, z)
      const name = cells.has(k) ? cells.get(k) : (y < SITE.y ? 'dirt' : 'air')
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
  }
}
const quiet = (fn) => async () => {
  const logs = []
  const log = console.log
  console.log = (m) => logs.push(String(m))
  try { await fn(logs) } finally { console.log = log }
}
const tick = () => new Promise((r) => setImmediate(r))

describe('castle upkeep on a tall castle', () => {
  it('a 10-high litter column next to a wall clears top-down from its top', quiet(async (logs) => {
    const cells = painted()
    const at = blueprint.absPlan(SITE, 0, V).at
    // the column hugs the west wall from outside (wall at SITE.x + 7, column at SITE.x + 6)
    const z = SITE.z + 10
    const x = SITE.x + 6
    assert.ok(at.has(key(SITE.x + 7, SITE.y + 1, z)) && !at.has(key(x, SITE.y, z)))
    for (let y = SITE.y; y < SITE.y + 10; y++) cells.set(key(x, y, z), 'dirt')
    const bot = worldBot(cells, { x: x + 0.5, y: SITE.y + 10, z: z + 0.5 }) // standing on its top
    const dug = []
    bot.dig = async (b) => {
      dug.push(b.position.y)
      cells.set(key(b.position.x, b.position.y, b.position.z), 'air')
      if (Math.floor(bot.entity.position.y) - 1 === b.position.y) bot.entity.position.y -= 1 // drop onto the next block
    }
    const ctx = { castle: own({ visitedAt: Date.now() }) }
    for (let i = 0; i < 80 && dug.length < 10; i++) { castle(bot, ctx); await tick() }
    assert.deepEqual(dug, Array.from({ length: 10 }, (_, i) => SITE.y + 9 - i), logs.filter((l) => /castle/.test(l)).slice(-5).join('|'))
    castle(bot, ctx)
    assert.ok(logs.includes(`castle upkeep kind=litter cell=${x},${SITE.y + 9},${z} result=ok`))
  }))

  it('a fresh tidy or repair gets a new stall window but keeps prior strikes', quiet(async () => {
    const st = own()
    const c = { x: SITE.x + 17, y: SITE.y, z: SITE.z, kind: 'air', idx: castle.LITTER_BOX_BASE + 7 }
    const bot = worldBot(new Map([[key(c.x, c.y, c.z), 'dirt']]), SITE)
    const ctx = { castle: st, castleUpkeep: c }
    const k = `2:${c.idx}`
    st.blocked[k] = { tries: 2, until: 0, why: 'unreachable' }
    const now = 1000000
    assert.equal(castle.upkeepDone(bot, ctx, st, now, c), false)
    castle.clearRepairYield(ctx)
    assert.equal(castle.upkeepDone(bot, ctx, st, now + 60000, c), false)
    assert.equal(st.blocked[k].tries, 2)
    assert.equal(castle.upkeepDone(bot, ctx, st, now + 120000, c), true)
    assert.equal(st.blocked[k].retired, true)
  }))

  it('an unreachable high target is retired and the next target is picked', quiet(async (logs) => {
    const st = own()
    const high = { x: SITE.x + 2, y: SITE.y + 25, z: SITE.z + 2, kind: 'air', idx: castle.LITTER_BOX_BASE + 7 }
    const next = { x: SITE.x + 9, y: SITE.y, z: SITE.z + 9, kind: 'air', idx: castle.LITTER_BOX_BASE + 8 }
    const list = [high, next]
    const bot = worldBot(new Map([[key(high.x, high.y, high.z), 'dirt'], [key(next.x, next.y, next.z), 'dirt']]), { x: SITE.x + 2.5, y: SITE.y, z: SITE.z + 2.5 })
    const ctx = { castle: st, castleUpkeep: high, castleGoalIdx: high.idx }
    let now = 1000000
    assert.equal(castle.nextLitter(st, list, now, bot, ctx).idx, high.idx, 'latched on the high target')
    // the walk never ends (isMoving latched): only the stall guard can strike
    bot.pathfinder.isMoving = () => true
    assert.equal(castle.upkeepDone(bot, ctx, st, now, high), false, 'arms the watch')
    now += 91000
    assert.equal(castle.upkeepDone(bot, ctx, st, now, high), true, 'struck after the stall window')
    assert.equal(st.blocked[`2:${high.idx}`].why, 'unreachable')
    assert.ok(logs.some((l) => l.startsWith(`castle upkeep kind=litter cell=${high.x},${high.y},${high.z} result=fail:unreachable`)))
    assert.equal(castle.nextLitter(st, list, now, bot, ctx).idx, next.idx, 'next target picked right away')
  }))

  it('h0lo.92: an in-reach target that is not cut yields before the 30 s idle guard, even on the access ladder', quiet(async (logs) => {
    const st = own()
    const cell = { x: SITE.x + 2, y: SITE.y + 20, z: SITE.z + 2, kind: 'air', idx: castle.LITTER_BOX_BASE + 7 }
    const next = { x: SITE.x + 9, y: SITE.y, z: SITE.z + 9, kind: 'air', idx: castle.LITTER_BOX_BASE + 8 }
    const bot = worldBot(new Map([[key(cell.x, cell.y, cell.z), 'dirt'], [key(next.x, next.y, next.z), 'dirt']]), { x: cell.x + 0.5, y: cell.y - 2, z: cell.z + 0.5 })
    // the access build reached its goal: castleFar carries the ladder flag
    const ctx = { castle: st, castleUpkeep: cell, castleGoalIdx: cell.idx, castleFar: { idx: cell.idx, build: true } }
    let now = 1000000
    const p = bot.entity.position
    p.x += 4.2 // just out of reach (4.0) while the watch arms
    assert.equal(castle.upkeepDone(bot, ctx, st, now, cell), false, 'arms the watch')
    now += 20000
    p.x -= 0.6 // a step under the 1-block progress reset crosses into reach: the short clock starts now
    assert.equal(castle.upkeepDone(bot, ctx, st, now, cell), false, 'entering reach is not struck at once')
    now += 16000
    assert.equal(castle.upkeepDone(bot, ctx, st, now, cell), true, 'struck well inside the idle window')
    assert.equal(st.blocked[`2:${cell.idx}`].why, 'in-reach-stall')
    assert.ok(logs.some((l) => l.includes('stage=stall-in-reach')))
    assert.equal(castle.nextLitter(st, [cell, next], now, bot, ctx).idx, next.idx, 'the sweep moves on, no re-open')
  }))
})

describe('explicit castle tidy with a distant torch repair (2pg9)', () => {
  for (const mode of ['local', 'walk', 'floor', 'player', 'automatic', 'expired', 'stopped']) {
    it(`keeps the existing dig protections and trip limit: ${mode}`, async t => {
      const { createTicker, handleChat } = require('../src/index')
      const cells = painted()
      const x = SITE.x + 6, y = SITE.y, z = SITE.z + 10
      const torch = blueprint.absPlan(SITE, 0, V).cells.find(c =>
        c.kind === 'torch' && Math.hypot(c.x - x, c.z - z) > 10)
      cells.set(key(torch.x, torch.y, torch.z), 'air')
      if (mode === 'floor') cells.set(key(x, y - 1, z), 'air')
      else cells.set(key(x, y, z), 'dirt')
      const bot = worldBot(cells, { x: x - (mode === 'walk' ? 5.5 : 0.5), y, z: z + 0.5 })
      bot.inventory.items = () => [{ name: 'torch', count: 64 }, { name: 'dirt', count: 64 }]
      bot.placeBlock = async (ref, face) => {
        const p = ref.position.plus(face)
        cells.set(key(p.x, p.y, p.z), 'dirt')
      }
      const dug = []
      bot.dig = async b => {
        dug.push(b.position)
        cells.set(key(b.position.x, b.position.y, b.position.z), 'air')
      }
      const ticker = createTicker({ bot, brain: null })
      t.after(() => ticker.destroy())
      const ctx = bot._tickerCtx
      ctx.castle = own({ visitedAt: 1 })
      let now = Date.now()
      t.mock.method(Date, 'now', () => now)
      if (mode !== 'automatic') handleChat(bot, ticker, 'Steve', 'castle tidy')
      if (mode === 'stopped') {
        handleChat(bot, ticker, 'Steve', 'castle stop')
        handleChat(bot, ticker, 'Steve', 'castle go')
      }
      if (mode === 'expired') now += 11 * 60000
      if (mode === 'player') bot.players.Steve = { username: 'Steve', entity: { position: new Vec3(x, y, z) } }
      assert.equal(castle.menuFact(bot, ctx), ['local', 'walk', 'floor'].includes(mode) ? 'clear' : 'torch-batch')
      castle(bot, ctx)
      await tick()
      assert.deepEqual(dug, mode === 'local' ? [new Vec3(x, y, z)] : [])
      if (mode === 'walk') {
        assert.equal(ctx.castleGoalIdx, ctx.castleUpkeep.idx)
        assert.deepEqual([ctx.castleUpkeep.x, ctx.castleUpkeep.z], [x, z])
        return
      }
      if (mode === 'floor') assert.equal(cells.get(key(x, y - 1, z)), 'dirt')
      if (mode === 'local' || mode === 'floor') {
        castle(bot, ctx)
        await tick()
      }
      assert.equal(ctx.castleGoalIdx, torch.idx, 'torch repair resumes once no local sweep is available')
    })
  }
})

describe('explicit maintenance before lighting', () => {
  function order(t, command) {
    const { createTicker, handleChat } = require('../src/index')
    const cells = painted()
    const plan = blueprint.absPlan(SITE, 0, V).cells
    const torch = plan.find(c => c.kind === 'torch')
    cells.set(key(torch.x, torch.y, torch.z), 'air')
    const bot = worldBot(cells, { x: SITE.x + 5.5, y: SITE.y, z: SITE.z + 10.5 })
    const chats = []
    bot.chat = s => chats.push(s)
    bot.inventory.items = () => [{ name: 'torch', count: 64 }, { name: 'dirt', count: 64 }]
    const ticker = createTicker({ bot, brain: null })
    t.after(() => ticker.destroy())
    const ctx = bot._tickerCtx
    ctx.castle = own({ visitedAt: 1 })
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const chat = cmd => handleChat(bot, ticker, 'Steve', cmd)
    chat(command)
    return { cells, plan, bot, ctx, chats, chat, advance: minutes => { now += minutes * 60000 } }
  }

  for (const command of ['castle tidy', 'castle repair']) {
    it(command + ' keeps funded fence repair ahead of even a held danger torch', t => {
      const { cells, plan, bot, ctx } = order(t, command)
      const fence = plan.find(c => c.kind === 'fence')
      cells.set(key(fence.x, fence.y, fence.z), 'air')
      bot.inventory.items = () => [{ name: 'torch', count: 64 }, { name: 'oak_fence', count: 64 }]
      ctx.castleDangerAt = Date.now()
      assert.equal(castle.menuFact(bot, ctx), 'fence-batch')
      castle(bot, ctx)
      assert.equal(ctx.castleGoalIdx, fence.idx)
    })
  }

  for (const kind of ['litter', 'fill']) {
    it('tidy handles nearby ' + kind + ' before a funded distant upper post, repair still chooses the post', t => {
      const { cells, bot, ctx, chat } = order(t, 'castle tidy')
      const post = blueprint.decorPlan(SITE, 0, V).cells.find(c => c.kind === 'fence' && c.dy === 1 && c.x >= SITE.x + 20)
      cells.set(key(post.x, post.y, post.z), 'air')
      const y = SITE.y - (kind === 'fill' ? 1 : 0)
      cells.set(key(SITE.x + 6, y, SITE.z + 10), kind === 'fill' ? 'air' : 'dirt')
      bot.inventory.items = () => [{ name: 'dirt', count: 16 }, { name: 'oak_fence', count: 16 }]
      assert.equal(castle.menuFact(bot, ctx), 'clear')
      castle(bot, ctx)
      assert.equal(ctx.castleUpkeep.y, y)
      chat('castle repair')
      assert.equal(castle.menuFact(bot, ctx), 'fence-batch')
    })
  }

  it('only a verified sweep extends the priority window, stop cancels it', async t => {
    const { cells, bot, ctx, advance, chat, chats } = order(t, 'castle repair')
    const k = key(SITE.x + 6, SITE.y, SITE.z + 10)
    cells.set(k, 'dirt')
    bot.dig = async b => cells.set(key(b.position.x, b.position.y, b.position.z), 'air')
    advance(9)
    assert.equal(castle.menuFact(bot, ctx), 'clear')
    castle(bot, ctx)
    await tick()
    assert.equal(cells.get(k), 'air')
    assert.equal(castle.menuFact(bot, ctx), 'torch-batch')
    advance(2)
    cells.set(k, 'dirt')
    assert.equal(castle.menuFact(bot, ctx), 'clear')
    const notes = chats.filter(s => s.startsWith('castle remaining'))
    assert.match(notes[0], /1 clutter \(partial\)/)
    assert.doesNotMatch(notes[0], /targets verified/)
    assert.match(notes[1], /targets verified 1$/)
    for (const query of ['castle status', 'castle where', 'castle', 'lighthouse']) {
      chat(query)
      assert.equal(castle.menuFact(bot, ctx), 'clear', query)
    }
    chat('stop')
    assert.equal(castle.menuFact(bot, ctx), 'torch-batch')
  })

  it('reports empty upper fence and gate slots separately from player blocks', t => {
    const { cells, ctx, bot, chats, chat } = order(t, 'castle tidy')
    const ring = blueprint.decorPlan(SITE, 0, V).cells
    const posts = ring.filter(c => c.kind === 'fence')
    const gate = ring.find(c => c.kind === 'gate')
    for (const c of [...posts.slice(0, 7), gate]) cells.set(key(c.x, c.y, c.z), 'air')
    const wall = posts[7]
    cells.set(key(wall.x, wall.y, wall.z), 'cobblestone_wall')
    assert.equal(castle.fenceGaps(bot, ctx.castle), 9)
    castle.menuFact(bot, ctx)
    assert.match(chats.find(s => s.startsWith('castle remaining')), /upper fence\/gate 8 empty, 1 obstructed \(cobblestone_wall\)/)
    chat('castle')
    assert.match(chats.at(-1), /gate 0\/1, 8 empty, 1 obstructed \(cobblestone_wall\)/)
    const read = bot.blockAt
    bot.blockAt = p => p.equals(gate) ? null : read(p)
    const status = castle.fenceStatus(bot, ctx.castle, { fence: { done: 109, total: 109 } })
    assert.equal(status.missing, 9)
    assert.match(status.line, /gate unseen, 7 empty, 1 obstructed/)
  })

  it('reports real remaining work, throttles repeats and names a stalled pass without claiming completion', t => {
    const { cells, ctx, bot, chats, advance } = order(t, 'castle tidy')
    cells.set(key(SITE.x + 6, SITE.y, SITE.z + 10), 'dirt')
    const lit = castle.litterTargets(bot, ctx, ctx.castle, Date.now())[0]
    ctx.castle.blocked[V + ':' + lit.idx] = { retired: true, why: 'protected' }
    castle.menuFact(bot, ctx)
    castle.menuFact(bot, ctx)
    const notes = () => chats.filter(s => s.startsWith('castle remaining'))
    assert.equal(notes().length, 1)
    assert.match(notes()[0], /structural gaps 1, 0 floor cells, 1 clutter.*1 blocked \(protected\)/)
    assert.doesNotMatch(notes()[0], /partial|targets verified/)
    ctx.step = 'castle'
    require('../src/step').stepFailed(ctx, 'no-target')
    castle.menuFact(bot, ctx)
    assert.match(notes()[1], /paused, no progress/)
    assert.doesNotMatch(ctx.castleTidyLine, /done/)
    advance(11)
    castle.menuFact(bot, ctx)
    assert.equal(notes().length, 2)
  })
})
