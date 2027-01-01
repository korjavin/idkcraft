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
    assert.match(notes[0], /1 clutter \(partial\) on site \(wider grounds excluded\)/)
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

describe('detached wooden moat post', () => {
  function post() {
    const st = own({ blueprintVersion: 3, rot: 2 })
    const ctx = { castle: st, step: 'castle', work: true }
    const cells = new Map()
    const x = SITE.x + 4, z = SITE.z + 17
    for (let dy = -2; dy <= 10; dy++) cells.set(key(x, SITE.y + dy, z), dy < 4 ? 'air' : 'oak_planks')
    const bot = worldBot(cells, { x: x + 2.5, y: SITE.y + 3, z: z + 0.5 })
    const list = () => {
      let pending
      do { pending = castle.litterTargets(bot, ctx, st, Date.now()) } while (ctx.castleLitter.partial)
      return pending.filter(c => c.x === x && c.z === z && c.y >= SITE.y)
    }
    castle.manualTidy(st, true)
    const cuts = []
    bot.dig = async b => {
      cuts.push(b.position.y)
      cells.set(key(x, b.position.y, z), 'air')
    }
    require('../src/behaviours/util').installDigGuard(bot, ctx)
    return { bot, st, ctx, cells, x, z, list, cuts }
  }

  it('only manual tidy clears all seven floating planks, including the last isolated remnant', quiet(async logs => {
    const { bot, st, ctx, list, cuts } = post()
    castle.manualTidy(st, false)
    assert.equal(list().length, 0)
    castle.manualTidy(st, true, true)
    assert.equal(list().length, 0)
    castle.manualTidy(st, true)
    assert.equal(list().length, 7)
    for (let i = 0; i < 7; i++) {
      const c = list().at(-1)
      bot.entity.position.y = c.y - 1
      castle.digCell(bot, ctx, st, c, Date.now())
      await tick()
      assert.equal(cuts.length, i + 1, logs.slice(-5).join('|'))
    }
    assert.equal(list().length, 0)
  }))

  it('rechecks the whole column even for a cached target', quiet(async () => {
    const { bot, st, ctx, cells, x, z, list, cuts } = post()
    const c = list().at(-1)
    assert.ok(c)
    for (const [dx, dy, dz, name] of [[0, -1, 0, 'oak_planks'], [0, 3, 0, 'stone'], [1, 10, 0, 'oak_planks'], [1, 7, 1, 'torch'], [0, 11, 0, 'chest'], [0, 6, 0, 'oak_log'], [0, 4, 0, 'oak_log']]) {
      const k = key(x + dx, SITE.y + dy, z + dz)
      const was = cells.get(k)
      cells.set(k, name)
      castle.digCell(bot, ctx, st, c, Date.now())
      await tick()
      assert.deepEqual(cuts, [], k)
      if (was) cells.set(k, was)
      else cells.delete(k)
    }
    const read = bot.blockAt
    bot.blockAt = p => p.x === x + 1 && p.z === z && p.y === SITE.y + 8 ? null : read(p)
    castle.digCell(bot, ctx, st, c, Date.now())
    await tick()
    assert.deepEqual(cuts, [])
    bot.blockAt = read
    bot.players.owner = { entity: { position: new Vec3(x + 0.5, SITE.y + 11, z + 0.5) } }
    castle.digCell(bot, ctx, st, c, Date.now())
    await tick()
    assert.deepEqual(cuts, [])
  }))
})

describe('automatic moat maintenance', () => {
  function fixture() {
    const st = own(), cells = painted()
    const c = { x: SITE.x + 3, y: SITE.y - 3, z: SITE.z + 8 }
    const k = key(c.x, c.y, c.z)
    cells.set(k, 'air')
    cells.set(key(c.x, c.y + 1, c.z), 'air')
    const bot = worldBot(cells, { x: c.x - 0.5, y: SITE.y, z: c.z + 0.5 })
    bot.time = { timeOfDay: 1000 }
    const ctx = { castle: st, work: true, step: 'castle' }
    return { st, bot, ctx, cells, k, c }
  }
  const automatic = fn => quiet(async logs => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try { await fn(logs) } finally {
      if (body === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = body
    }
  })

  it('runs the guarded filler on a normal visit, yielding to a new order during equip', automatic(async logs => {
    for (const interrupt of [false, true]) {
      const { st, bot, ctx, cells, k } = fixture()
      bot.equip = async item => {
        bot.heldItem = item
        if (interrupt) ctx.deforest = {}
      }
      bot.placeBlock = async (ref, face, { canPlace }) => {
        if (canPlace()) cells.set(key(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z), 'dirt')
      }
      assert.equal(castle.menuFact(bot, ctx), 'clear')
      castle(bot, ctx)
      await tick()
      assert.equal(bot.heldItem?.name, 'dirt', logs.slice(-6).join('|'))
      assert.equal(cells.get(k), interrupt ? 'air' : 'dirt')
      assert.equal(castle.moatChoice(bot, ctx, st, null, Date.now()), null)
    }
  }))

  it('a stale, unfunded or unreachable visit never creates ordinary floor demand', automatic(async () => {
    const { st, bot, ctx } = fixture()
    const now = Date.now()
    const choose = (at, cell = null) => castle.moatChoice(bot, ctx, st, cell, at)
    assert.equal(choose(now, { kind: 'dig' }), null)
    assert.ok(choose(now, { kind: 'stairs' })?.lining)
    bot.inventory.items = () => []
    assert.equal(choose(now), null)
    assert.equal(castle.fillTargets(bot, ctx, st, now).some(c => c.lining), false)
    bot.inventory.items = () => [{ name: 'dirt', count: 32 }]
    assert.equal(choose(now + 91000), null)
    assert.ok(choose(now + 3600001)?.lining)
    st.parked = true
    assert.equal(choose(now + 3600002), null)
  }))

  for (const count of [20, 1]) it(`one Gothic worker revisits canal gaps (count=${count}) before the last wall cells`, automatic(async () => {
    const roster = process.env.BOT_FLEET
    process.env.BOT_FLEET = 'Lead,Finisher'
    try {
      const st = own({ blueprintVersion: 200006, phase: 'body', fleetProject: 1, progress: { done: 28249, total: 28254 } })
      const dig = blueprint.absPlan(SITE, 0, st.blueprintVersion).cells.filter(c => c.kind === 'dig')
      const blocks = new Map(dig.map(c => [key(c.x, c.y, c.z), 'air']))
      const floor = dig.filter(c => c.y === SITE.y - 6).slice(0, count)
      for (const c of floor) blocks.set(key(c.x, c.y - 1, c.z), 'air')
      const bot = worldBot(blocks, new Vec3(SITE.x + 40, SITE.y, SITE.z + 40))
      bot.time = { timeOfDay: 100 }
      const ctx = { castle: st, work: true, step: 'castle' }
      const now = Date.now()
      const choose = (at = now) => castle.moatChoice(bot, ctx, st, { kind: 'stone' }, at)
      bot.username = 'Lead'
      assert.equal(choose(), null)
      bot.username = 'Finisher'
      const cut = key(dig[0].x, dig[0].y, dig[0].z)
      blocks.set(cut, 'stone')
      assert.equal(choose(), null)
      blocks.set(cut, 'air')
      assert.equal(choose(now + 60000)?.lining, 'floor')
      assert.equal(choose(now + 151000), null)
      assert.equal(choose(now + 180001)?.lining, 'floor')
      if (count === 1) {
        const gap = choose(now + 180001)
        const entry = { retired: true, tries: 8, ever: 8, why: 'unreachable', until: now }
        st.blocked['200006:' + gap.idx] = entry
        assert.equal(choose(now + 301000), null)
        entry.why = 'protected'
        assert.equal(choose(now + 601000), null)
        entry.why = 'unreachable'
        assert.equal(choose(now + 722000)?.idx, gap.idx)
        assert.equal(entry.ever, 8)
        assert.equal(entry.tries, 0)
      }
      ctx.deforest = {}
      assert.equal(choose(now + 722001), null)
    } finally {
      if (roster === undefined) delete process.env.BOT_FLEET
      else process.env.BOT_FLEET = roster
    }
  }))

  it('uses the nearest stocked chest, including reserve, and abandons a stale read', automatic(async logs => {
    for (const name of ['dirt', 'cobblestone', 'stone', 'andesite', 'stale']) {
      const stale = name === 'stale'
      const { st, bot, ctx, cells, c } = fixture()
      const stock = x => ({ x, y: SITE.y, z: c.z, at: Date.now(), contents: { [stale ? 'dirt' : name]: 64 } })
      ctx.chests = [stock(c.x + 9), stock(c.x - 2)]
      for (const p of ctx.chests) cells.set(key(p.x, p.y, p.z), 'chest')
      let blocks = 0, opened
      bot.inventory.items = () => [{ name, count: blocks }]
      bot.openChest = async block => {
        opened = block.position
        return {
          containerItems: () => stale ? [] : [{ name, count: 64, type: 3 }],
          withdraw: async (_, __, n) => { blocks += n },
          close() {},
        }
      }
      assert.equal(castle.menuFact(bot, ctx), 'clear')
      castle(bot, ctx)
      await tick()
      assert.equal(opened?.x, c.x - 2, logs.slice(-6).join('|'))
      const reserve = name === 'dirt' ? castle.SHELTER_RESERVE : castle.reserveOf('stone')
      assert.equal(blocks, stale ? 0 : reserve + 1)
      assert.equal(!!castle.moatChoice(bot, ctx, st, null, Date.now()), !stale)
    }
  }))
})

describe('canal lining placement', () => {
  function bank() {
    const st = own({ fleetProject: true })
    const ctx = { castle: st, step: 'castle', work: true }
    const c = { x: 110, y: 61, z: 210, idx: 123, kind: 'stone', prep: 'fill', lining: 'floor' }
    const cells = new Map()
    for (let y = c.y; y < SITE.y; y++) cells.set(key(c.x, y, c.z), 'air')
    const bot = worldBot(cells, new Vec3(107.3, 64, 212.7))
    const read = bot.blockAt
    bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
    return { bot, st, ctx, c, cells }
  }

  it('keeps walking to an open canal gap when another gap becomes closer', quiet(async () => {
    const { bot, ctx, st, c, cells } = bank()
    bot.entity.position = new Vec3(100, 64, 210)
    const other = { ...c, x: 105, idx: c.idx + 1 }
    cells.set(key(other.x, other.y, other.z), 'air')
    assert.ok(castle.repairApproach(bot, ctx, st, c, 1000))
    const choose = () => castle.nextFill(st, [other, c], 2000, bot, ctx)
    assert.equal(choose(), c)
    cells.set(key(c.x, c.y, c.z), 'stone')
    assert.equal(choose(), other)
  }))

  it('a stranded canal approach holds just that landing and tries the next gap immediately', quiet(async () => {
    const { bot, ctx, st, c } = bank()
    castle.repairApproach(bot, ctx, st, c, 1000)
    const first = bot.pathfinder.goal
    ctx.lastPathStatus = 'noPath'
    castle.repairApproach(bot, ctx, st, c, 2000)
    assert.equal(ctx.castleRepairYieldUntil, undefined)
    assert.ok(ctx.castleLandingHolds[0].to.equals(new Vec3(first.x, first.y, first.z)))
    const other = { ...c, x: c.x + 1, idx: c.idx + 1 }
    castle.repairApproach(bot, ctx, st, other, 3000)
    assert.ok(bot.pathfinder.goal)
    assert.notDeepEqual(bot.pathfinder.goal, first)
  }))

  it('defers a canal landing inside the flee radius without a strike', quiet(async () => {
    const { bot, ctx, st, c } = bank()
    ctx.fleetCreeper = { x: c.x, z: c.z + 7, radius: 9, until: 31000 }
    assert.ok(castle.repairApproach(bot, ctx, st, c, 1000))
    assert.ok(!bot.pathfinder.goal)
    assert.deepEqual(Object.values(st.blocked), [{ tries: 0, until: 31000, why: 'creeper' }])
    assert.ok(castle.repairApproach(bot, ctx, st, c, 31001))
    assert.ok(bot.pathfinder.goal)
  }))

  it('prefers the open canal bed over climbing back to the bank for a wall', quiet(async () => {
    const { bot, ctx, st, c, cells } = bank()
    c.lining = 'wall'
    for (let y = c.y - 3; y < SITE.y; y++) cells.set(key(c.x + 1, y, c.z), 'air')
    bot.entity.position = new Vec3(c.x + 40, c.y - 3, c.z)
    assert.ok(castle.repairApproach(bot, ctx, st, c, 1000))
    assert.equal(bot.pathfinder.goal.y, c.y - 3)
  }))

  it('prefers the canal under the bridge to a sealed pocket behind the wall', quiet(async () => {
    const { bot, ctx, st, c, cells } = bank()
    Object.assign(st, { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006 })
    Object.assign(c, { x: 208, y: 60, z: 30, lining: 'wall' })
    bot.entity.position = new Vec3(205, 64, 32)
    cells.set('208,60,30', 'air')
    cells.set('207,60,30', 'air')
    cells.set('207,61,30', 'air')
    for (let y = 58; y <= 62; y++) cells.set(key(209, y, 30), 'air')
    cells.set('209,63,30', 'oak_planks')
    assert.ok(castle.repairApproach(bot, ctx, st, c, 1000))
    const { x, y, z } = bot.pathfinder.goal
    assert.deepEqual([x, y, z], [209, 58, 30])
  }))

  it('approaches a middle wall hole from the canal bed three blocks below', quiet(async () => {
    const { bot, ctx, st, c, cells } = bank()
    c.lining = 'wall'
    for (let x = c.x + 1; x <= c.x + 3; x++) {
      for (let y = c.y - 3; y < SITE.y; y++) cells.set(key(x, y, c.z), 'air')
    }
    bot.entity.position = new Vec3(c.x + 10, c.y - 3, c.z)
    for (let x = c.x - 3; x <= c.x + 3; x++) for (let z = c.z - 3; z <= c.z + 3; z++) cells.set(key(x, SITE.y, z), 'stone')
    assert.ok(castle.repairApproach(bot, ctx, st, c, 1000))
    assert.equal(bot.pathfinder.goal.y, c.y - 3)
  }))

  it('walks to the lip for a deep floor and can still place from below grade', quiet(async () => {
    const { bot, ctx, st, c } = bank()
    assert.equal(castle.repairApproach(bot, ctx, st, c, 1000), true)
    const { x, y, z } = bot.pathfinder.goal
    assert.equal(Math.hypot(x - c.x, z - c.z), 1)
    bot.entity.position = new Vec3(x + 0.3, y, z + 0.7)
    assert.equal(castle.repairApproach(bot, ctx, st, c, 2000), false)
    bot.entity.position = new Vec3(c.x + 1.5, c.y - 1, c.z + 0.5)
    assert.equal(castle.repairApproach(bot, ctx, st, c, 3000), false)
  }))

  it('retries from another bank tile when the actual stop misses the support face', quiet(async logs => {
    const { bot, ctx, st, c, cells } = bank()
    for (let x = 107; x <= 113; x++) for (let z = 207; z <= 213; z++) {
      if (x !== 108 || z !== 212) cells.set(key(x, 64, z), 'stone')
    }
    assert.equal(castle.repairApproach(bot, ctx, st, c, 1000), true)
    assert.equal(bot.pathfinder.goal.x, 108)
    bot.entity.position = new Vec3(108.2, 64, 212.8)
    cells.delete(key(109, 64, 210))
    assert.equal(castle.repairApproach(bot, ctx, st, c, 2000), true)
    assert.equal(bot.pathfinder.goal.x, 109)
    assert.ok(logs.some(l => l.includes('result=short')))
    assert.ok(!logs.some(l => l.includes('result=arrived')))
  }))


  for (const change of ['none', 'stop', 'water', 'owner']) it('rechecks after equip on ' + change, quiet(async () => {
    const st = own(), cells = painted()
    const c = { x: SITE.x + 3, y: SITE.y - 3, z: SITE.z + 8 }
    const k = key(c.x, c.y, c.z)
    cells.set(k, 'air')
    cells.set(key(c.x, c.y + 1, c.z), 'air')
    const bot = worldBot(cells, { x: c.x - 0.5, y: SITE.y, z: c.z + 0.5 })
    const ctx = { castle: st, work: true, step: 'castle' }
    castle.manualTidy(st, true)
    const target = castle.fillTargets(bot, ctx, st, Date.now()).find(t => key(t.x, t.y, t.z) === k)
    assert.equal(target.lining, 'floor')
    let placed = false
    bot.equip = async item => {
      bot.heldItem = item
      if (change === 'stop') castle.manualTidy(st, false)
      if (change === 'water') cells.set(k, 'water')
      if (change === 'owner') bot.players.Owner = { entity: { position: new Vec3(c.x + 0.5, c.y, c.z + 0.5) } }
    }
    bot.placeBlock = async (ref, face, { canPlace }) => {
      placed = canPlace()
      if (placed) cells.set(k, 'dirt')
    }
    castle.placeCell(bot, ctx, st, target, bot.inventory.items()[0], Date.now())
    await tick()
    assert.equal(bot.heldItem?.name, 'dirt')
    assert.equal(placed, change === 'none')
  }))
})

describe('detached oak touching the rear wall', () => {
  function oak() {
    const st = own({ blueprintVersion: 3, rot: 2 })
    const ctx = { castle: st, step: 'castle', work: true }
    const cells = new Map()
    const { at } = blueprint.absPlan(SITE, st.rot, 3)
    const frame = [...at.values()].find(c => c.kind === 'frame' && c.y === SITE.y + 7 &&
      !at.has(key(c.x, c.y, c.z - 1)) && !at.has(key(c.x, c.y, c.z - 2)))
    const p = new Vec3(frame.x, frame.y, frame.z - 1)
    const put = (p, name) => cells.set(key(p.x, p.y, p.z), name)
    for (const c of at.values()) if (c.kind === 'dig') put(c, 'air')
    put(frame, 'oak_log')
    put(p, 'oak_log')
    for (let x = -1; x <= 1; x++) for (let y = 0; y <= 2; y++) put(p.offset(x, y, -1), 'oak_leaves')
    const bot = worldBot(cells, p.offset(-2, -1, 0))
    const read = bot.blockAt
    bot.blockAt = q => {
      const b = read(q)
      b.getProperties = () => b.name === 'oak_leaves' ? { persistent: false, distance: 1 } : { axis: 'y' }
      return b
    }
    const list = () => {
      let pending
      do { pending = castle.litterTargets(bot, ctx, st, Date.now()) } while (ctx.castleLitter.partial)
      return pending
    }
    const dug = []
    bot.dig = async b => { dug.push(String(b.position)); put(b.position, 'air') }
    require('../src/behaviours/util').installDigGuard(bot, ctx)
    return { bot, st, ctx, put, p, frame, list, dug }
  }

  it('a player leaf invalidates the cached survey for every target', () => {
    const { bot, ctx, st, p } = oak()
    const { member } = require('../src/behaviours/castle-crown')
    const visit = {}
    const leaf = p.offset(0, 0, -1)
    assert.ok(member(bot, ctx, st, visit, p))
    const read = bot.blockAt
    bot.blockAt = q => {
      const b = read(q)
      if (q.equals(leaf)) b.getProperties = () => ({ persistent: true, distance: 1 })
      return b
    }
    assert.equal(member(bot, ctx, st, visit, p, true), false)
    assert.equal(visit.crowns.size, 0)
    assert.equal(member(bot, ctx, st, visit, p), false)
  })

  it('only explicit tidy selects the wild crown and preserves the adjacent frame', quiet(async logs => {
    const { bot, ctx, st, list, p, frame, dug } = oak()
    castle.manualTidy(st, true, true)
    assert.equal(list().length, 0)
    castle.manualTidy(st, true)
    const targets = list()
    assert.equal(targets.length, 10)
    const log = targets.find(c => p.equals(c))
    assert.ok(log)
    castle.digCell(bot, ctx, st, log, Date.now())
    await tick()
    assert.deepEqual(dug, [String(p)], logs.slice(-4).join('|'))
    assert.equal(bot.blockAt(frame).name, 'oak_log')
  }))

  it('a new connection, a chest, or an occupant revokes a scheduled cut', quiet(async () => {
    const { bot, ctx, st, list, p, dug, put } = oak()
    castle.manualTidy(st, true)
    const log = list().find(c => p.equals(c))
    assert.ok(log)
    for (const name of ['oak_log', 'chest', 'dirt']) {
      put(p.offset(0, -1, 0), name)
      castle.digCell(bot, ctx, st, log, Date.now())
      await tick()
    }
    put(p.offset(0, -1, 0), 'air')
    bot.players.Owner = { entity: { position: p.offset(0.5, 1, 0.5) } }
    castle.digCell(bot, ctx, st, log, Date.now())
    await tick()
    assert.equal(dug.length, 0)
  }))
})

it('a branch visible from a dry landing is preferred to a nearer leaf behind the wall', () => {
  const st = own({ blueprintVersion: 3, rot: 2 })
  const ctx = { step: 'castle', castle: st, work: true }
  const log = { x: 115, y: 68, z: 205, idx: 12345, crown: true }
  const leaf = { x: 117, y: 67, z: 206, idx: 12346, crown: true }
  const cells = new Map([[key(log.x, log.y, log.z), 'oak_log'], [key(leaf.x, leaf.y, leaf.z), 'oak_leaves']])
  const bot = worldBot(cells, new Vec3(117.5, 64, 208.5))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  bot.world = { raycast: eye => ({ position: eye.z === 206.5 ? log : { x: 117, y: 66, z: 207 } }) }
  assert.equal(castle.nextLitter(st, [leaf, log], Date.now(), bot, ctx), log)
  bot.world.raycast = () => null
  assert.equal(castle.nextLitter(st, [leaf, log], Date.now(), bot, ctx), leaf)
})

it('a large dry moat requests a refill without spending the shelter reserve', quiet(async () => {
  const st = own(), cells = painted()
  for (let z = 8; z < 17; z++) {
    for (let dy = -3; dy < 0; dy++) cells.set(key(SITE.x + 3, SITE.y + dy, SITE.z + z), 'air')
  }
  const bot = worldBot(cells, { x: SITE.x + 2.5, y: SITE.y, z: SITE.z + 8.5 })
  bot.time = { timeOfDay: 3000 }
  bot.inventory.items = () => [{ name: 'dirt', count: 8 }, { name: 'cobblestone', count: 7 }]
  const ctx = { castle: st, work: true, step: 'castle' }
  castle.manualTidy(st, true)
  assert.equal(castle.menuFact(bot, ctx), 'stone-none')
  assert.equal(ctx.castleWord.repair, true)
  ctx.step = 'castlefetch'
  ctx.stepStatus = 'running'
  ctx.castleFetch = { kind: 'stone' }
  cells.set(key(SITE.x + 3, SITE.y - 1, SITE.z + 8), 'dirt')
  ctx.castleLitter = null
  assert.equal(castle.menuFact(bot, ctx), 'stone-none', 'walking past clutter keeps the supply trip')
  assert.equal(castle.menuFact(bot, ctx, Date.now() + 61000), 'clear', 'expired refill releases the sweep')
  bot.inventory.items = () => [{ name: 'dirt', count: 16 }]
  assert.equal(castle.menuFact(bot, ctx), 'clear')
}))

it('a complete lighthouse uses a visible stair stance before trying a floating platform', () => {
  const st = own({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(24) })
  const stair = blueprint.absPlan(SITE, 0, st.blueprintVersion).cells.find(c => c.kind === 'stairs' && c.y === SITE.y + 7)
  const p = new Vec3(stair.x, stair.y + 1, stair.z)
  const cells = new Map([[key(stair.x, stair.y, stair.z), 'oak_stairs']])
  const bot = worldBot(cells, p.offset(0, -8, 0))
  const read = bot.blockAt
  bot.blockAt = q => ({ ...read(q), getProperties: () => ({ facing: blueprint.faceName(stair.face), half: 'bottom' }) })
  const high = p.offset(1, 3, 0)
  const target = { x: high.x, y: high.y, z: high.z, idx: 2200010, sweepName: 'dirt' }
  const floating = { ...target, y: SITE.y + 6, idx: 2200011 }
  bot.world = { raycast: () => ({ position: high }) }
  const pick = () => castle.nextLitter(st, [floating, target], Date.now(), bot, {})
  assert.equal(pick().idx, target.idx)
  assert.deepEqual(pick().sweepStand, p)
  const now = Date.now()
  const ctx = { castleLandingHolds: [{ project: st, to: p.clone(), until: now + 90000 }] }
  const adjacent = { ...target, idx: target.idx + 2 }
  assert.equal(castle.nextLitter(st, [adjacent], now, bot, ctx).sweepStand, undefined)
  assert.deepEqual(castle.nextLitter(st, [adjacent], now + 90000, bot, ctx).sweepStand, p)
  cells.set(key(p.x, p.y + 1, p.z), 'stone')
  assert.equal(pick().sweepStand, undefined)
  cells.delete(key(p.x, p.y + 1, p.z))
  bot.world.raycast = () => null
  assert.equal(pick().sweepStand, undefined)
})

it('a lighthouse fallback can see the target from a lower ledge behind a blocked approach', () => {
  const st = own({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(24) })
  const bot = worldBot(new Map([[key(105, 75, 205), 'dirt'], [key(106, 73, 205), 'diorite']]), new Vec3(101, 64, 205))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const c = { x: 104, y: 77, z: 206, kind: 'air', idx: 2100104, sweepName: 'dirt' }
  bot.world = { raycast: eye => ({ position: eye.x > 106 ? new Vec3(104, 77, 206) : new Vec3(105, 77, 206) }) }
  const ctx = { castle: st, castleGoalIdx: c.idx, lastPathStatus: 'noPath' }
  ctx.castleGoal = bot.pathfinder.goal = {}
  castle.repairApproach(bot, ctx, st, c, Date.now())
  assert.equal(bot.pathfinder.goal.x, 106)
  assert.equal(bot.pathfinder.goal.y, 74)
})

it('a failed lighthouse platform walk changes the landing for adjacent litter', () => {
  const st = own({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(24) })
  const bot = worldBot(new Map([[key(105, 75, 205), 'dirt'], [key(106, 75, 205), 'diorite']]), new Vec3(101, 64, 205))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const ctx = { castle: st }
  const now = Date.now()
  function approach(x, time) {
    const c = { x, y: 77, z: 206, kind: 'air', idx: 2100000 + x, sweepName: 'dirt' }
    ctx.castleGoalIdx = c.idx
    ctx.castleGoal = bot.pathfinder.goal ||= {}
    ctx.lastPathStatus = 'noPath'
    castle.repairApproach(bot, ctx, st, c, time)
    return bot.pathfinder.goal?.x
  }
  assert.equal(approach(104, now), 105)
  approach(104, now + 1000)
  assert.equal(approach(105, now + 2000), 106)
  approach(105, now + 3000)
  assert.equal(approach(104, now + 92000), 105)
})

it('a stationary residence litter failure changes the landing on the next retry', () => {
  const st = own({ fleetProject: 21 })
  const bot = worldBot(new Map([[key(105, 65, 205), 'dirt'], [key(106, 65, 205), 'diorite']]), new Vec3(98, 70, 205))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const ctx = { castle: st }
  const now = Date.now()
  function approach(x, time) {
    const c = { x, y: 67, z: 206, kind: 'air', idx: 2100000 + x, sweepName: 'dirt' }
    ctx.castleGoalIdx = c.idx
    ctx.castleGoal = bot.pathfinder.goal ||= {}
    ctx.lastPathStatus = 'noPath'
    castle.repairApproach(bot, ctx, st, c, time)
    return bot.pathfinder.goal?.x
  }
  assert.equal(approach(104, now), 105)
  approach(104, now + 1000)
  assert.equal(approach(104, now + 94000), 106)
  approach(104, now + 95000)
  assert.equal(approach(104, now + 182000), 105)
})

it('ko6e: a failed Gothic climb prefers another landing next dawn', () => {
  const st = own({ fleetProject: 23, blueprintVersion: 200006 })
  const blocks = new Map([[key(105, 73, 205), 'dirt'], [key(106, 73, 205), 'diorite']])
  const bot = worldBot(blocks, new Vec3(98, 67, 205))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const ctx = { castle: st }
  const now = Date.now()
  function approach(x, time) {
    const c = { x, y: 75, z: 206, kind: 'air', idx: 2100000 + x, sweepName: 'dirt' }
    ctx.castleGoalIdx = c.idx
    ctx.castleGoal = bot.pathfinder.goal ||= {}
    ctx.lastPathStatus = 'noPath'
    castle.repairApproach(bot, ctx, st, c, time)
    return bot.pathfinder.goal?.x
  }
  assert.equal(approach(104, now), 105)
  approach(104, now + 1000)
  // A neighbouring target fails on a different ledge before night.
  assert.equal(approach(103, now + 60000), 106)
  approach(103, now + 61000)
  assert.equal(approach(104, now + 1200000), 106)
  approach(104, now + 1201000)
  // A third landing becomes available while both previous failures are fresh.
  blocks.set(key(107, 73, 205), 'stone')
  assert.equal(approach(104, now + 1500000), 107)
  approach(104, now + 1501000)
  assert.equal(approach(104, now + 2400000), 105)
})

it('assigns the elevated lighthouse interior to one member even when others latch the same target', t => {
  const prior = process.env.BOT_FLEET
  t.after(() => { if (prior === undefined) delete process.env.BOT_FLEET; else process.env.BOT_FLEET = prior })
  process.env.BOT_FLEET = 'A,B,C,D'
  const st = own({ fleetProject: 20, blueprintVersion: blueprint.lighthouseVersion(92) })
  const shaft = { x: SITE.x + 4, y: SITE.y + 35, z: SITE.z + 6, idx: 2200010 }
  const outside = { ...shaft, z: SITE.z + 9, idx: 2200011 }
  const bot = worldBot(new Map(), new Vec3(shaft.x + 0.5, shaft.y, shaft.z + 1.5))
  for (const username of ['A', 'B', 'C', 'D']) {
    bot.username = username
    const pick = castle.nextLitter(st, [shaft, outside], Date.now(), bot, { castleGoalIdx: shaft.idx })
    assert.equal(pick, username === 'A' ? shaft : outside)
    if (username !== 'A') {
      const high = { ...outside, y: shaft.y + 12 }
      assert.equal(castle.nextLitter(st, [high], Date.now(), bot, {}), null)
      const low = { ...outside, y: SITE.y }
      assert.equal(castle.nextLitter(st, [high, low], Date.now(), bot, {}), low)
    }
  }
})

it('stops the current fleet approach on reaching visible overhead dirt', () => {
  const bot = worldBot(new Map([['168,89,39', 'dirt']]), new Vec3(167.5, 85, 39.5))
  const st = own({ fleetProject: true, phase: 'body' })
  const cell = { x: 168, y: 89, z: 39, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'dirt' }
  const goal = bot.pathfinder.goal = {}
  const ctx = { castle: st, castleGoal: goal, castleGoalIdx: cell.idx }
  bot.pathfinder.isMoving = () => true
  bot.world = { raycast: () => null }
  castle.digCell(bot, ctx, st, cell, Date.now())
  assert.equal(bot.pathfinder.goal, goal)
  bot.world.raycast = () => ({ position: new Vec3(168, 89, 39) })
  castle.digCell(bot, ctx, st, cell, Date.now())
  assert.equal(bot.pathfinder.goal, null)
})

it('retries high fleet dirt from a visible landing and rejects a blocked view', () => {
  const cell = { x: 198, y: 88, z: 31, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'dirt' }
  const st = own({ fleetProject: true, phase: 'body' })
  st.blocked[V + ':' + cell.idx] = { why: 'unreachable', tries: 7, until: 0 }
  for (const visible of [false, true]) {
    const bot = worldBot(new Map([['198,88,31', 'dirt'], ['201,84,31', 'dirt']]), new Vec3(201.2, 80, 33.8))
    bot.world = { raycast: () => visible ? { position: new Vec3(198, 88, 31) } : null }
    castle.digCell(bot, { castle: st }, st, cell, Date.now())
    const { x, y, z } = bot.pathfinder.goal
    assert.deepEqual([x, y, z], visible ? [201, 85, 31] : [198, 88, 31])
  }
})

it('retries dirt in a Gothic plank slot from the adjacent deck, never the block being dug', () => {
  const cell = { x: 198, y: 89, z: 35, idx: 123, kind: 'planks' }
  const st = own({ fleetProject: true, phase: 'body', blueprintVersion: 200006 })
  st.blocked['200006:123'] = { why: 'unreachable', tries: 2, until: 0 }
  for (const deck of ['air', 'oak_planks']) {
    const bot = worldBot(new Map([['198,89,35', 'dirt'], ['197,89,35', deck]]), new Vec3(199.4, 85, 40.5))
    bot.world = { raycast: () => ({ position: new Vec3(198, 89, 35) }) }
    castle.digCell(bot, { castle: st }, st, cell, Date.now())
    const { x, y, z } = bot.pathfinder.goal
    assert.deepEqual([x, y, z], deck === 'air' ? [198, 89, 35] : [197, 90, 35])
  }
})

it('pauses a fleet wall without a strike when crossing reverses the trap exit', t => {
  const st = own({ fleetProject: true, phase: 'body', blueprintVersion: 200006 })
  const bot = worldBot(new Map(), new Vec3(165.5, 90, 51.5))
  const ctx = { castle: st, castleGoalIdx: 123 }
  const cell = { x: 164, y: 90, z: 51, idx: 123, kind: 'stone' }
  const exits = [new Vec3(164, 91, 52), new Vec3(165, 90, 51)]
  t.mock.method(require('../src/enclosed'), 'trapsSelf', () => exits.shift())
  const now = Date.now()
  castle.placeCell(bot, ctx, st, cell, { name: 'cobblestone' }, now)
  assert.equal(bot.pathfinder.goal.z, 52)
  bot.entity.position = new Vec3(164.5, 91, 52.5)
  castle.placeCell(bot, ctx, st, { ...cell }, { name: 'cobblestone' }, now + 1000)
  assert.deepEqual(st.blocked['200006:123'], { why: 'traps-self', until: now + 16000, tries: 0 })
  assert.equal(ctx.castleGoalIdx, -1)
})

it('targets visible Gothic roof footing on the first dirt obstruction walk', () => {
  const cell = { x: 177, y: 101, z: 15, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'dirt' }
  const st = own({ fleetProject: 23, phase: 'prep', blueprintVersion: 200006 })
  for (const visible of [false, true]) {
    const bot = worldBot(new Map([['177,101,15', 'dirt'], ['179,99,17', 'oak_planks']]), new Vec3(180.8, 100, 18.8))
    bot.world = { raycast: () => visible ? { position: new Vec3(177, 101, 15) } : null }
    castle.digCell(bot, { castle: st }, st, cell, Date.now())
    const { x, y, z } = bot.pathfinder.goal
    assert.deepEqual([x, y, z], visible ? [179, 100, 17] : [177, 101, 15])
  }
})

it('routes Gothic prep to visible roof footing for an andesite obstruction', () => {
  const cell = { x: 166, y: 104, z: 45, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'andesite' }
  const st = own({ fleetProject: 23, phase: 'prep', blueprintVersion: 200006 })
  const bot = worldBot(new Map([['166,104,45', 'andesite'], ['163,101,46', 'dirt']]), new Vec3(172.6, 96, 43.5))
  bot.world = { raycast: () => ({ position: new Vec3(166, 104, 45) }) }
  castle.digCell(bot, { castle: st }, st, cell, Date.now())
  const { x, y, z } = bot.pathfinder.goal
  assert.deepEqual([x, y, z], [163, 102, 46])
})

it('tries another visible roof stand after the nearest overhead stand was unreachable', () => {
  const cell = { x: 184, y: 104, z: 49, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'cobblestone' }
  for (const [tries, expected] of [[0, 187], [1, 182], [2, 187]]) {
    const blocked = { '200006:-123': { why: 'unreachable', tries } }
    const st = own({ fleetProject: 23, phase: 'prep', blueprintVersion: 200006, blocked })
    const bot = worldBot(new Map([['184,104,49', 'cobblestone'], ['187,102,49', 'dirt'], ['182,102,49', 'dirt']]), new Vec3(187.5, 93, 49.5))
    bot.world = { raycast: () => ({ position: new Vec3(184, 104, 49) }) }
    castle.digCell(bot, { castle: st }, st, cell, Date.now())
    assert.equal(bot.pathfinder.goal.x, expected)
  }
})

it('routes level Gothic obstructions across a roof gap to visible footing', () => {
  const cell = { x: 194, y: 103, z: 43, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'andesite' }
  const st = own({ fleetProject: 23, phase: 'prep', blueprintVersion: 200006 })
  for (const visible of [false, true]) {
    const bot = worldBot(new Map([['194,103,43', 'andesite'], ['189,102,43', 'dirt'], ['193,99,42', 'birch_planks']]), new Vec3(189.6, 103, 43.5))
    bot.world = { raycast: () => visible ? { position: new Vec3(194, 103, 43) } : null }
    castle.digCell(bot, { castle: st }, st, cell, Date.now())
    const { x, y, z } = bot.pathfinder.goal
    assert.deepEqual([x, y, z], visible ? [193, 100, 42] : [194, 103, 43])
  }
})

for (const recorded of [true, false]) it(`Gothic sweep retries from visible grade after noPath (recorded=${recorded})`, () => {
  const st = own({ fleetProject: 23, blueprintVersion: 200006 })
  const bot = worldBot(new Map([[key(113, 63, 214), 'stone'], [key(114, 67, 215), 'dirt']]), new Vec3(101, 64, 214))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const c = castle.litterCell(st, 81, 115, 68, 214)
  if (recorded) c.sweepName = 'tuff'
  bot.world = { raycast: eye => ({ position: eye.y < 66 && eye.z === 214.5 ? new Vec3(115, 68, 214) : new Vec3(114, 68, 214) }) }
  const ctx = { castle: st, castleGoalIdx: c.idx, lastPathStatus: 'noPath' }
  ctx.castleGoal = bot.pathfinder.goal = {}
  castle.repairApproach(bot, ctx, st, c, Date.now())
  const { x, y, z } = bot.pathfinder.goal
  assert.deepEqual([x, y, z], [113, 64, 214])
})

it('avoids the same failed Gothic landing when the approach reverses after cooldown', () => {
  const cell = { x: 194, y: 91, z: 21, idx: -123, kind: 'air', prep: 'obstruction', obstruction: 'dirt' }
  const st = own({ fleetProject: 23, phase: 'prep', blueprintVersion: 200006 })
  const blocks = new Map([['194,91,21', 'dirt'], ['193,88,21', 'oak_planks'], ['195,88,21', 'oak_planks']])
  const now = Date.now()
  for (const [x, expected] of [[188, 193], [201, 195]]) {
    const bot = worldBot(blocks, new Vec3(x, 89, 9))
    bot.world = { raycast: () => ({ position: new Vec3(194, 91, 21) }) }
    const ctx = { castle: st }
    castle.digCell(bot, ctx, st, cell, now + (x - 188) * 10000)
    assert.equal(bot.pathfinder.goal.x, expected)
    ctx.lastPathStatus = 'noPath'
    castle.blockCell(ctx, st, cell, 'unreachable', now)
  }
})

it('Gothic cleanup prefers a supported bank to a nearer floating scaffold', () => {
  const st = own({ fleetProject: 23, blueprintVersion: 200006 })
  const bot = worldBot(new Map([
    [key(113, 66, 214), 'andesite'],
    [key(117, 66, 214), 'grass_block'], [key(117, 65, 214), 'dirt']
  ]), new Vec3(101, 64, 214))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const c = castle.litterCell(st, 81, 115, 70, 214)
  bot.world = { raycast: () => ({ position: new Vec3(115, 70, 214) }) }
  const ctx = { castle: st, castleGoalIdx: c.idx, lastPathStatus: 'noPath' }
  ctx.castleGoal = bot.pathfinder.goal = {}
  castle.repairApproach(bot, ctx, st, c, Date.now())
  assert.equal(bot.pathfinder.goal.x, 117)
})

it('Gothic cleanup can stand directly under suspended andesite with headroom', () => {
  const st = own({ site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006 })
  const bot = worldBot(new Map([
    [key(172, 76, 57), 'tuff'], [key(172, 80, 57), 'andesite']
  ]), new Vec3(171, 64, 57))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const c = castle.litterCell(st, 81, 172, 80, 57)
  bot.world = { raycast: () => ({ position: new Vec3(172, 80, 57) }) }
  const ctx = { castle: st, castleGoalIdx: c.idx, lastPathStatus: 'noPath' }
  ctx.castleGoal = bot.pathfinder.goal = {}
  castle.repairApproach(bot, ctx, st, c, Date.now())
  const { x, y, z } = bot.pathfinder.goal
  assert.deepEqual([x, y, z], [172, 77, 57])
})

it('Gothic sweep sees a scaffold two below the roof lip beside an isolated stack', () => {
  const st = own({ site: { x: 143, y: 64, z: -13 }, rot: 1, fleetProject: 23, blueprintVersion: 200006 })
  const bot = worldBot(new Map([
    [key(167, 107, 22), 'granite'], [key(167, 106, 22), 'cobblestone'], [key(167, 105, 22), 'cobblestone'],
    [key(168, 105, 23), 'andesite'], [key(168, 104, 23), 'dirt'],
    [key(167, 106, 23), 'diorite']
  ]), new Vec3(189, 107, 21))
  const read = bot.blockAt
  bot.blockAt = p => ({ ...read(p), shapes: [[0, 0, 0, 1, 1, 1]] })
  const c = castle.litterCell(st, 81, 167, 106, 23)
  bot.world = { raycast: () => ({ position: new Vec3(167, 106, 23) }) }
  const ctx = { castle: st, castleGoalIdx: c.idx, lastPathStatus: 'noPath' }
  ctx.castleGoal = bot.pathfinder.goal = {}
  castle.repairApproach(bot, ctx, st, c, Date.now())
  const { x, y, z } = bot.pathfinder.goal
  assert.deepEqual([x, y, z], [167, 108, 22])
})

it('only the lead prioritizes a small completed Gothic moat breach and revisits it after five minutes', t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  t.mock.method(require('../src/fleet-castle'), 'roster', () => ['Lead', 'Helper'])
  const now = Date.now()
  for (const username of ['Lead', 'Helper']) {
    const st = own({ blueprintVersion: 200006, fleetProject: 23 })
    const dig = blueprint.absPlan(SITE, 0, st.blueprintVersion).cells.filter(c => c.kind === 'dig')
    const cells = new Map(dig.map(c => [key(c.x, c.y, c.z), 'air']))
    const floor = dig.find(c => c.y === SITE.y - 6)
    cells.set(key(floor.x, floor.y - 1, floor.z), 'air')
    const bot = worldBot(cells, new Vec3(SITE.x + 40, SITE.y, SITE.z + 40))
    bot.time = { timeOfDay: 500 }
    bot.username = username
    const ctx = { castle: st, work: true, step: 'castle' }
    const choose = ms => castle.moatChoice(bot, ctx, st, null, now + ms)
    assert.equal(choose(0)?.scaffoldSweep, username === 'Lead')
    assert.equal(choose(120000), null)
    assert.equal(!!choose(300001), username === 'Lead')
    cells.set(key(floor.x, floor.y - 1, floor.z), 'stone')
    assert.equal(choose(300002), null)
  }
})
