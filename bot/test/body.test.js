'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const body = require('../src/body')
const { createTicker } = require('../src/index')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
    floored() { return pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
  }
  return p
}

function mockBot() {
  const calls = { setGoal: 0, stop: 0, jump: 0, goals: [], clears: 0 }
  const controls = {}
  const bot = {
    calls,
    controls,
    username: 'IdkBot',
    players: {},
    entities: {},
    health: 20,
    food: 20,
    entity: { position: pos(0, 64, 0) },
    pathfinder: {
      goal: null,
      setGoal: (g) => {
        calls.setGoal++
        calls.goals.push(g)
        bot.pathfinder.goal = g
        // NOTE: deliberately does not clear controls (unlike tick.test.js):
        // the switch tests below pin claimBody's explicit clear.
      },
      stop: () => { calls.stop++ },
      isMoving: () => false,
      setMovements: (m) => { calls.movements = m }
    },
    setControlState: (control, val) => {
      controls[control] = !!val
      if (control === 'jump') calls.jump = val ? 1 : 0
    },
    clearControlStates: () => {
      calls.clears++
      for (const k in controls) controls[k] = false
      calls.jump = 0
    },
    getControlState: (control) => !!controls[control],
    chat: () => {}
  }
  return bot
}

function mockBrain(decision) {
  return {
    calls: 0,
    async decide() {
      this.calls++
      return decision || { action: 'follow', sprint: false, source: 'jev' }
    }
  }
}

describe('pickOwner', () => {
  const cases = [
    [{ paused: true, work: true }, 'stop'],
    [{ breath: true, bring: {} }, 'breath'],
    [{ stuck: { by: 'follow' }, lead: {} }, 'recover'],
    [{ comehome: { phase: 'walk' }, lead: {} }, 'comehome'],
    [{ lead: {}, bring: {} }, 'lead'],
    [{ bring: {}, work: true }, 'bring'],
    [{ flat: {}, work: true }, 'flat'],
    [{ flat: { parked: true }, work: true }, 'work'], // parked flat never dispatches
    [{ inShelter: true, work: true }, 'shelter'],
    [{ work: true }, 'work'],
    [{}, 'idle'],
    [null, 'idle'],
  ]
  for (const [ctx, want] of cases) {
    it(`picks ${want} for ${JSON.stringify(ctx)}`, () => {
      assert.equal(body.pickOwner(ctx), want)
    })
  }
})

describe('movementsFor', () => {
  function ctxWithMov(over = {}) {
    return {
      movements: { canDig: true, allowSprinting: false, allowParkour: true },
      lastGoalKey: '',
      lastPathNodes: null,
      ...over,
    }
  }
  const bot = { entity: { position: pos(0, 64, 0) } }

  it('applies defaults on a plain ctx', () => {
    const ctx = ctxWithMov()
    ctx.movements.allowSprinting = true
    ctx.movements.allowParkour = false
    ctx.movements.canDig = false
    body.movementsFor('idle', bot, ctx)
    assert.equal(ctx.movements.canDig, true)
    assert.equal(ctx.movements.allowSprinting, false)
    assert.equal(ctx.movements.allowParkour, true)
  })

  it('g0z.18: castle step above the reserve scaffolds with dirt only; cobble returns at the reserve or off the step', () => {
    // Walk-proof store (vmzq.31, revmux 01 core-1): the reserve-as-scaffold
    // half of g0z.18 pillared the last 16 away walking (prod run6). Cobble
    // now stays out of the set at any count while dirt is held; only a
    // dirt-empty pack scaffolds with cobble (the vmzq.29 never-empty rule).
    const DIRT = 9
    const COBBLE = 14
    let cobble = 48
    let dirt = 3
    const b = {
      entity: { position: pos(0, 64, 0) },
      registry: { itemsByName: { dirt: { id: DIRT }, cobblestone: { id: COBBLE } } },
      inventory: { items: () => [{ name: 'cobblestone', count: cobble }, ...(dirt > 0 ? [{ name: 'dirt', count: dirt }] : [])] },
    }
    const ctx = ctxWithMov({ work: true, step: 'castle', castle: { site: { x: 0, y: 64, z: 0 } } })
    ctx.movements.scafoldingBlocks = [DIRT, COBBLE]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT], '48 cobble on the castle step: no cobble scaffold')
    cobble = 16 // at the SCAFFOLD_LOW reserve with dirt held: still walk-proof
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT])
    dirt = 0 // dirt spent: cobble returns (never an empty set)
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT, COBBLE])
    cobble = 48
    dirt = 3
    body.movementsFor('work', b, ctx)
    ctx.step = 'forage'
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT, COBBLE], 'other steps keep the default')
  })

  it('vmzq.38: castle stone variants scaffold with cobble and count toward the castle reserve', () => {
    const DIRT = 9
    const COBBLE = 14
    const GRANITE = 15
    const b = {
      entity: { position: pos(0, 64, 0) },
      registry: { itemsByName: { dirt: { id: DIRT }, cobblestone: { id: COBBLE }, granite: { id: GRANITE } } },
      inventory: { items: () => [{ name: 'granite', count: 40 }, { name: 'dirt', count: 3 }] },
    }
    const ctx = ctxWithMov({ work: true, step: 'forage' })
    ctx.movements.scafoldingBlocks = [DIRT, COBBLE]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT, COBBLE, GRANITE], 'granite scaffolds off the castle step')
    ctx.step = 'castle'
    ctx.castle = { site: { x: 0, y: 64, z: 0 } }
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT], '40 granite on the castle step: kept for the walls')
  })

  it('vmzq.31: castlefetch walks cobble walk-proof like the castle step', () => {
    const DIRT = 9
    const COBBLE = 14
    const b = {
      entity: { position: pos(0, 64, 0) },
      registry: { itemsByName: { dirt: { id: DIRT }, cobblestone: { id: COBBLE } } },
      inventory: { items: () => [{ name: 'cobblestone', count: 12 }, { name: 'dirt', count: 20 }] },
    }
    const ctx = ctxWithMov({ work: true, step: 'castlefetch', castle: { site: { x: 0, y: 64, z: 0 } } })
    ctx.movements.scafoldingBlocks = [DIRT, COBBLE]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT], 'fetch walks spend dirt, never the cobble store')
  })

  it('vmzq.29: castle step with cobble above the reserve but no dirt keeps cobble as scaffold', () => {
    const DIRT = 9
    const COBBLE = 14
    let items = [{ name: 'cobblestone', count: 40 }]
    const b = {
      entity: { position: pos(0, 64, 0) },
      registry: { itemsByName: { dirt: { id: DIRT }, cobblestone: { id: COBBLE } } },
      inventory: { items: () => items },
    }
    const ctx = ctxWithMov({ work: true, step: 'castle', castle: { site: { x: 0, y: 64, z: 0 } } })
    ctx.movements.scafoldingBlocks = [DIRT, COBBLE]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT, COBBLE], 'no dirt: cobble stays scaffold (never an empty set)')
    items = [{ name: 'cobblestone', count: 40 }, { name: 'dirt', count: 2 }]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT], 'dirt on hand: g0z.18 rule holds')
    items = [{ name: 'cobblestone', count: 40 }]
    body.movementsFor('work', b, ctx)
    assert.deepEqual(ctx.movements.scafoldingBlocks, [DIRT, COBBLE], 'dirt spent: cobble returns')
  })

  it('no-ops without movements', () => {
    assert.doesNotThrow(() => body.movementsFor('work', bot, {}))
  })

  it('borrows no-dig on the gohome walk', () => {
    const ctx = ctxWithMov({ work: true, step: 'gohome', gohome: { phase: 'walk' }, home: { site: { x: 0, y: 64, z: 0 } } })
    body.movementsFor('work', bot, ctx)
    assert.equal(ctx.movements.canDig, false)
  })

  it('re-opens the drill when the walk phase moves or the home is gone', () => {
    const walk = { work: true, step: 'gohome', gohome: { phase: 'open' }, home: { site: { x: 0, y: 64, z: 0 } } }
    const ctx = ctxWithMov(walk)
    ctx.movements.canDig = false
    body.movementsFor('work', bot, ctx)
    assert.equal(ctx.movements.canDig, true)
    const noHome = ctxWithMov({ work: true, step: 'gohome', gohome: { phase: 'walk' }, home: null })
    noHome.movements.canDig = false
    body.movementsFor('work', bot, noHome)
    assert.equal(noHome.movements.canDig, true)
  })

  it('borrows no-dig on the comehome walk and seat, releases elsewhere', () => {
    for (const phase of ['walk', 'seat']) {
      const ctx = ctxWithMov({ comehome: { phase, exiting: false } })
      body.movementsFor('comehome', bot, ctx)
      assert.equal(ctx.movements.canDig, false, phase)
    }
    for (const order of [{ phase: 'open', exiting: false }, { phase: 'walk', exiting: true }, null]) {
      const ctx = ctxWithMov({ comehome: order })
      ctx.movements.canDig = false
      body.movementsFor('comehome', bot, ctx)
      assert.equal(ctx.movements.canDig, true, JSON.stringify(order))
    }
  })

  it('borrows no-dig on the deep dispatch stash, never from ctx', () => {
    const ctx = ctxWithMov({ deep: { phase: 'dig' } })
    body.movementsFor('work', bot, ctx)
    assert.equal(ctx.movements.canDig, true) // stale ctx.deep alone borrows nothing
    ctx.deepRan = true // deep() dispatched this tick
    body.movementsFor('work', bot, ctx)
    assert.equal(ctx.movements.canDig, false)
    // The applyDecision post-dispatch refresh must not reopen it (core-1):
    // deep runs inside applyDecision, after the pre-claim.
    body.movementsFor('work', bot, ctx, { sprint: true })
    assert.equal(ctx.movements.canDig, false)
  })

  it('opens the follow gate only far, flat, fresh and asked', () => {
    const base = {
      followRan: true,
      lastGoalKey: 'follow:Steve',
      lastPathNodes: [{ x: 3, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }],
    }
    const extra = { sprint: true, target: { position: pos(25, 64, 0) }, dist: 25 }
    const open = ctxWithMov(base)
    body.movementsFor('idle', bot, open, extra)
    assert.equal(open.movements.allowSprinting, true)
    assert.equal(open.movements.allowParkour, false)
    const closed = [
      [{ ...base, followRan: false }, extra, 'stale key without dispatch'],
      [{ ...base, lastGoalKey: 'fight:9' }, extra, 'fight key'],
      [base, { sprint: true, target: null, dist: 25 }, 'no target'],
      [base, { sprint: true, target: extra.target, dist: 5 }, 'near'],
      [{ ...base, lastPathNodes: [{ x: 3, y: 65, z: 0 }] }, extra, 'unlevel node'],
      [{ ...base, lastPathNodes: null }, extra, 'no plan'],
      [base, undefined, 'tick-start mode applies no sprint'],
    ]
    for (const [over, ex, why] of closed) {
      const ctx = ctxWithMov(over)
      body.movementsFor('idle', bot, ctx, ex)
      assert.equal(ctx.movements.allowSprinting, false, why)
      assert.equal(ctx.movements.allowParkour, true, why)
    }
  })

  it('opens the shelter gate off the stashed leg anchor', () => {
    const leg = { x: 30, y: 64, z: 0 }
    const nodes = [{ x: 3, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }]
    const open = ctxWithMov({ shelterLeg: leg, lastGoalKey: 'gohome-walk', lastPathNodes: nodes })
    body.movementsFor('work', bot, open, { sprint: true })
    assert.equal(open.movements.allowSprinting, true)
    assert.equal(open.movements.allowParkour, false)
    const near = ctxWithMov({ shelterLeg: { x: 2, y: 64, z: 0 }, lastGoalKey: 'gohome-walk', lastPathNodes: nodes })
    body.movementsFor('work', bot, near, { sprint: true })
    assert.equal(near.movements.allowSprinting, false)
    const wrongKey = ctxWithMov({ shelterLeg: leg, lastGoalKey: 'gather:oak', lastPathNodes: nodes })
    body.movementsFor('work', bot, wrongKey, { sprint: true })
    assert.equal(wrongKey.movements.allowSprinting, false)
    const noStash = ctxWithMov({ lastGoalKey: 'gohome-walk', lastPathNodes: nodes })
    body.movementsFor('work', bot, noStash, { sprint: true })
    assert.equal(noStash.movements.allowSprinting, false)
  })
})

describe('claimBody', () => {
  it('boots silently and applies the flags', () => {
    const bot = mockBot()
    const ctx = { movements: { canDig: true, allowSprinting: true, allowParkour: true } }
    body.claimBody(bot, ctx, 'idle')
    assert.deepEqual(ctx.body, { owner: 'idle' })
    assert.equal(ctx.movements.allowSprinting, false)
    assert.equal(bot.calls.setGoal, 0) // no live goal: no null call
  })

  it('a switch nulls the live goal, clears controls and logs once', () => {
    const bot = mockBot()
    const ctx = { movements: { canDig: true, allowSprinting: false, allowParkour: true } }
    bot.pathfinder.goal = { kind: 'live' }
    bot.setControlState('forward', true)
    const lines = []
    const origLog = console.log
    console.log = (m) => { lines.push(String(m)) }
    try {
      body.claimBody(bot, ctx, 'idle')
      body.claimBody(bot, ctx, 'bring')
    } finally {
      console.log = origLog
    }
    assert.equal(bot.pathfinder.goal, null)
    assert.ok(bot.calls.goals.includes(null))
    assert.equal(bot.getControlState('forward'), false)
    assert.ok(bot.calls.clears >= 1)
    assert.deepEqual(lines, ['body owner idle -> bring'])
  })

  it('a switch clears controls without nulling a moving goal', () => {
    const bot = mockBot()
    bot.pathfinder.isMoving = () => true
    const ctx = { movements: { canDig: true, allowSprinting: false, allowParkour: true } }
    body.claimBody(bot, ctx, 'idle')
    const goal = { kind: 'live' }
    bot.pathfinder.goal = goal
    bot.setControlState('forward', true)
    const clears = bot.calls.clears
    body.claimBody(bot, ctx, 'bring')
    assert.equal(bot.pathfinder.goal, goal) // moving executor untouched (latch safety)
    assert.ok(!bot.calls.goals.includes(null))
    assert.equal(bot.getControlState('forward'), false) // explicit clear only
    assert.equal(bot.calls.clears, clears + 1)
  })

  it('same owner refreshes flags without touching goal or controls', () => {
    const bot = mockBot()
    const ctx = { movements: { canDig: true, allowSprinting: false, allowParkour: true } }
    body.claimBody(bot, ctx, 'idle')
    const goal = { kind: 'live' }
    bot.pathfinder.goal = goal
    bot.setControlState('forward', true)
    const setGoals = bot.calls.setGoal
    const clears = bot.calls.clears
    body.claimBody(bot, ctx, 'idle')
    assert.equal(bot.calls.setGoal, setGoals)
    assert.equal(bot.calls.clears, clears)
    assert.equal(bot.pathfinder.goal, goal)
    assert.equal(bot.getControlState('forward'), true)
  })

  it('the tripwire warns once when flags move behind the lease', () => {
    const bot = mockBot()
    const ctx = { movements: { canDig: true, allowSprinting: false, allowParkour: true } }
    body.claimBody(bot, ctx, 'idle')
    const warns = []
    const origWarn = console.warn
    console.warn = (m) => { warns.push(String(m)) }
    try {
      ctx.movements.canDig = false // outside writer
      body.claimBody(bot, ctx, 'idle')
      ctx.movements.canDig = true // flip back: still the same flag
      body.claimBody(bot, ctx, 'idle')
    } finally {
      console.warn = origWarn
    }
    assert.equal(warns.length, 1)
    assert.match(warns[0], /body lease violation: canDig flipped outside movementsFor/)
  })

  it('resetTick clears the dispatch stashes', () => {
    const ctx = { followRan: true, shelterLeg: { x: 1, y: 2, z: 3 }, deepRan: true }
    body.resetTick(ctx)
    assert.equal(ctx.followRan, false)
    assert.equal(ctx.shelterLeg, null)
    assert.equal(ctx.deepRan, false)
  })
})

describe('ticker body lease', () => {
  it('an owner change clears the goal and control states', async () => {
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: { id: 7, position: pos(10, 64, 0) } } }
    const ticker = createTicker({ bot, brain: mockBrain(), tickMs: 10, idleTickMs: 10 })
    ticker.setMovements({ canDig: true, allowSprinting: false, allowParkour: true })
    await ticker.tick() // follow owns: live follow goal
    assert.equal(bot._tickerCtx.body.owner, 'idle')
    assert.ok(bot.pathfinder.goal)
    assert.match(bot._tickerCtx.lastGoalKey, /^follow:/)
    bot.setControlState('forward', true)
    ticker.setLead({ name: 'coal', pos: pos(10, 64, 0) }) // order takes the body next tick
    await ticker.tick()
    assert.equal(bot._tickerCtx.body.owner, 'lead')
    assert.ok(bot.calls.goals.includes(null)) // the follow goal died on the switch
    assert.equal(bot.getControlState('forward'), false)
    assert.match(bot._tickerCtx.lastGoalKey, /^lead:/) // the new owner re-issued
  })

  it('a switch to an order clears controls but never nulls a moving goal', async () => {
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: { id: 7, position: pos(10, 64, 0) } } }
    const ticker = createTicker({ bot, brain: mockBrain(), tickMs: 10, idleTickMs: 10 })
    ticker.setMovements({ canDig: true, allowSprinting: false, allowParkour: true })
    await ticker.tick() // follow owns: live follow goal
    bot.setControlState('forward', true)
    bot.pathfinder.isMoving = () => true
    ticker.setLead({ name: 'coal', pos: pos(10, 64, 0) })
    await ticker.tick()
    assert.equal(bot._tickerCtx.body.owner, 'lead')
    assert.ok(!bot.calls.goals.includes(null)) // moving executor untouched (latch safety)
    assert.equal(bot.getControlState('forward'), false) // explicit clear only
    assert.match(bot._tickerCtx.lastGoalKey, /^lead:/) // the new owner overwrote on issue
  })
})

describe('castle break guard (g0z.55)', () => {
  const castle = require('../src/castle')
  const { guardCastle } = require('../src/behaviours/castle')
  const { movementsToSettings } = require('../src/bridge/index')
  const SITE = { x: 8, y: 65, z: -12 }
  const blocksByName = {}
  let id = 1
  for (const n of ['cobblestone', 'stone', 'deepslate', 'granite', 'tuff', 'oak_planks', 'oak_log', 'oak_fence', 'oak_door', 'torch', 'cobblestone_stairs', 'glass_pane', 'dirt', 'grass_block', 'chest']) {
    blocksByName[n] = { id: id++, name: n, diggable: true }
  }
  const registry = { blocksByName, itemsByName: {} }
  const v2Bot = () => ({ registry, pathfinder: { movements: { canDig: true, exclusionAreasBreak: [], blocksCantBreak: new Set([blocksByName.chest.id]) } } })

  function withBody(value, fn) {
    const prev = process.env.BOT_BODY
    if (value == null) delete process.env.BOT_BODY
    else process.env.BOT_BODY = value
    try { fn() } finally {
      if (prev == null) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  }

  it('v1 per-cell guard: walls and the fence decor row veto, natural stone outside is free, forget releases', () => {
    const bot = { pathfinder: { movements: { exclusionAreasBreak: [], exclusionAreasPlace: [] } } }
    const ctx = { castle: { site: SITE, rot: 0, blueprintVersion: 3 } }
    guardCastle(bot, ctx)
    const brk = (b) => bot.pathfinder.movements.exclusionAreasBreak.reduce((s, f) => s + f(b), 0)
    const wall = castle.absPlan(SITE, 0, 3).cells.find((c) => c.kind === 'stone')
    const fence = castle.decorPlan(SITE, 0, 3).cells.find((c) => c.kind === 'fence')
    assert.ok(brk({ name: 'cobblestone', position: wall }) >= 100)
    assert.ok(brk({ name: 'oak_fence', position: fence }) >= 100)
    assert.equal(brk({ name: 'stone', position: { x: SITE.x + 200, y: 60, z: SITE.z } }), 0)
    ctx.castle = null
    assert.equal(brk({ name: 'cobblestone', position: wall }), 0)
  })

  it('v1 (mineflayer body): movementsFor installs nothing', () => {
    withBody(null, () => {
      const bot = v2Bot()
      body.movementsFor('work', bot, {})
      assert.equal(bot.pathfinder.movements.exclusionAreasBreak.length, 0)
    })
  })

  it('v2 (baritone body): castle names reach blocksToAvoidBreaking, once per Movements, no castle needed', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      body.movementsFor('work', bot, {})
      body.movementsFor('work', bot, {})
      const mov = bot.pathfinder.movements
      assert.equal(mov.exclusionAreasBreak.length, 1)
      assert.equal(mov.exclusionAreasBreak[0]({ name: 'cobblestone', position: { x: 0, y: 0, z: 0 } }), 0, 'names only, no per-cell cost')
      const set = movementsToSettings(mov, registry)
      const avoid = set.blocksToAvoidBreaking.split(',')
      const ban = set.blocksToDisallowBreaking.split(',')
      // Natural bulk kinds: a cost (v2 still tunnels rock, neuc.46 CLUSTER-BARE); built-only: a hard ban.
      for (const n of ['stone', 'deepslate', 'granite', 'tuff', 'oak_log']) assert.ok(avoid.includes(n) && !ban.includes(n), n)
      assert.ok(avoid.includes('chest'), 'the default cant-break still crosses')
      for (const n of ['cobblestone', 'oak_planks', 'oak_fence', 'oak_door', 'torch', 'cobblestone_stairs', 'glass_pane']) {
        assert.ok(ban.includes(n), n)
      }
      // Transit soil (idkcraft-pjsl): natural ground is break-banned for v2
      // pathing (the old neither-list state let Baritone tunnel castle
      // floors and fence underpassages for transit).
      for (const n of ['dirt', 'grass_block']) assert.ok(ban.includes(n) && !avoid.includes(n), n)
    })
  })

  it('v2 (neuc.46): laid rock (granite/tuff) is banned only near its own castle (never a peer castle); stone/deepslate stay a cost, logs banned near', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      const ctx = { castle: { site: SITE, rot: 0, blueprintVersion: 3, phase: 'complete' } }
      const sync = () => {
        body.movementsFor('work', bot, ctx)
        const set = movementsToSettings(bot.pathfinder.movements, registry)
        return { avoid: set.blocksToAvoidBreaking.split(','), ban: set.blocksToDisallowBreaking.split(',') }
      }
      bot.entity = { position: { x: SITE.x + 5, y: 65, z: SITE.z + 5 } }
      let s = sync()
      for (const n of ['granite', 'tuff', 'cobblestone', 'oak_log']) assert.ok(s.ban.includes(n) && !s.avoid.includes(n), `near: ${n}`)
      for (const n of ['stone', 'deepslate']) assert.ok(s.avoid.includes(n) && !s.ban.includes(n), `near: ${n}`)
      let pushes = 0
      bot.pathfinder.setMovements = () => { pushes++ }
      sync()
      assert.equal(pushes, 0, 'no flip, no push')
      bot.entity.position = { x: SITE.x + 300, y: 40, z: SITE.z } // a cave far off: the CLUSTER-BARE shape
      s = sync()
      assert.equal(pushes, 1, 'crossing the range mid-goal re-pushes the settings')
      for (const n of ['granite', 'tuff']) assert.ok(s.avoid.includes(n) && !s.ban.includes(n), `far: ${n}`)
      assert.ok(s.ban.includes('cobblestone'), 'built-only kinds stay banned far off')
      assert.equal(bot.pathfinder.movements.exclusionAreasBreak.length, 1, 'one guard fn across the switch')
      ctx.peerCastle = ctx.castle; ctx.castle = null // a peer (v1) castle never scopes the ban
      bot.entity.position = { x: SITE.x + 5, y: 65, z: SITE.z + 5 }
      assert.ok(sync().avoid.includes('granite'), 'peer castle only: avoid only')
    })
  })

  it('fleet grading approaches cannot tunnel under the site, even on a settings refresh', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      bot.entity = { position: { x: 10, y: 55, z: -8 } }
      const ctx = { step: 'castle', castle: { site: SITE, phase: 'prep', fleetProject: '200' } }
      const sync = () => {
        body.movementsFor('work', bot, ctx)
        return movementsToSettings(bot.pathfinder.movements, registry)
      }
      assert.equal(sync().allowBreak, 'false')
      assert.equal(sync().allowBreakAnyway, 'air')
      assert.equal(sync().allowPlace, 'false')
      ctx.castle.phase = 'build'
      assert.equal(sync().allowBreak, 'true')
    })
  })

  it('fleet moat walks never scaffold on dispatch or refresh, then release for masonry', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      bot.entity = { position: { x: 214, y: 60, z: 28 } }
      const ctx = { step: 'castle', castle: { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'build', fleetProject: true } }
      const place = extra => {
        body.movementsFor('work', bot, ctx, extra)
        return movementsToSettings(bot.pathfinder.movements, registry).allowPlace
      }
      assert.equal(place(), 'true')
      assert.equal(place({ moatWalk: true }), 'false')
      bot.pathfinder.goal = { moatWalk: true }
      assert.equal(place(), 'false')
      ctx.castleBuildFlight = true
      assert.equal(place(), 'true')
      bot.pathfinder.goal = null
      ctx.castleBuildFlight = false
      assert.equal(place(), 'true')
    })
  })

  it('v2 place guard (g0z.64): allowPlace false within 48 of any known castle centre (a peer one with ctx.castle = null), true at 60; the flip re-pushes once', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      const peer = { site: SITE, rot: 0, blueprintVersion: 3, phase: 'complete' }
      const ctx = { castle: null, knownCastles: [peer] }
      const { w, d } = castle.siteDimensions(0, 3)
      const cx = SITE.x + w / 2, cz = SITE.z + d / 2
      const sync = () => { body.movementsFor('work', bot, ctx); return movementsToSettings(bot.pathfinder.movements, registry).allowPlace }
      bot.entity = { position: { x: cx + 48, y: 65, z: cz } }
      assert.equal(sync(), 'false', '48 from a peer castle centre')
      ctx.reachBuild = { x: cx, y: 80, z: cz, until: Date.now() + 60000, how: 'baritone' }
      assert.equal(sync(), 'true', 'a live reach window (reach.js) lets Baritone pillar/bridge')
      assert.equal(movementsToSettings(bot.pathfinder.movements, registry).allowInventory, 'true', 'window: Baritone swaps pack dirt to the hotbar')
      ctx.reachBuild.until = 0
      assert.equal(sync(), 'false', 'expired window: guard back')
      assert.equal(movementsToSettings(bot.pathfinder.movements, registry).allowInventory, 'false')
      let pushes = 0
      bot.pathfinder.setMovements = () => { pushes++ }
      sync()
      assert.equal(pushes, 0, 'no flip, no push')
      bot.entity.position = { x: cx + 60, y: 65, z: cz }
      assert.equal(sync(), 'true', '60 off')
      assert.equal(pushes, 1, 'crossing out re-pushes once')
      sync()
      assert.equal(pushes, 1, 'still far: no push')
      ctx.knownCastles = []
      ctx.castle = { site: SITE, rot: 0, blueprintVersion: 3, phase: 'build' } // own, in progress
      bot.entity.position = { x: cx, y: 65, z: cz + 40 }
      assert.equal(sync(), 'false', 'own castle in progress')
      ctx.castle.phase = 'prep'; ctx.step = 'castle' // own castle step levelling the site
      ctx.reachBuild = { x: cx, y: 80, z: cz, until: Date.now() + 60000, how: 'baritone' }
      assert.equal(sync(), 'false', 'prep: no Baritone scaffold inside the site, reach window or not (ping-pong)')
      ctx.reachBuild = null; ctx.castle.phase = 'build'; delete ctx.step
      assert.equal(pushes, 2)
      ctx.step = 'castle' // the own lay keeps its approaches
      ctx.knownCastles = [{ ...ctx.castle }] // memory's refresh-time copy of the own castle, since replaced (rig lay 8.0)
      assert.equal(sync(), 'false', 'h0lo.63: own castle step outside the footprint walks guarded (the yard gate)')
      assert.equal(pushes, 2)
      bot.entity.position = { x: cx, y: 65, z: cz }
      assert.equal(sync(), 'true', 'own castle step inside the footprint, stale own copy in knownCastles')
      assert.equal(pushes, 3)
      ctx.knownCastles = [{ ...peer, site: { x: SITE.x, y: SITE.y, z: SITE.z + 10 } }] // a peer castle 10 off the own site
      assert.equal(sync(), 'true', 'own castle step: Baritone builder lays even with a peer castle in range')
      assert.equal(pushes, 3)
      ctx.knownCastles = []
      ctx.step = 'castlefetch'
      assert.equal(sync(), 'false', 'other steps by the own castle')
      assert.equal(pushes, 4)
      pushes = 2
      ctx.step = 'build' // the house build keeps its throwaway towers by a castle
      assert.equal(sync(), 'true', 'house build step by the own castle')
      ctx.knownCastles = [{ ...ctx.castle }] // memory's refresh-time copy of the own castle (castle.anyCastle dedupes by site)
      assert.equal(sync(), 'true', 'house build step, stale own copy is not a peer')
      ctx.knownCastles = []
      assert.equal(pushes, 3)
      ctx.castle = null; ctx.knownCastles = [peer] // a peer castle keeps the guard on the build step
      assert.equal(sync(), 'false', 'house build step by a peer castle')
      assert.equal(pushes, 4)
      ctx.buildCellsInFlight = true // the builder batch places whoever owns the castle in range (5g43 core-2)
      assert.equal(sync(), 'true', 'house build batch in flight by a peer castle')
      assert.equal(pushes, 5)
      ctx.buildCellsInFlight = false
      assert.equal(sync(), 'false', 'between batches the guard is back on')
      assert.equal(pushes, 6)
      ctx.castle = { site: SITE, rot: 0, blueprintVersion: 3, phase: 'complete' } // own, complete
      ctx.knownCastles = []
      ctx.step = 'castle'
      assert.equal(sync(), 'false', 'complete own castle step without a builder batch: decor/sweep walks guarded (5g43 core-1)')
      assert.equal(pushes, 7)
      ctx.castleBuildFlight = true // complete-phase repair re-issues the schematic
      assert.equal(sync(), 'true', 'complete own castle step with a builder batch in flight')
      assert.equal(pushes, 8)
    })
  })

  it('allows only the active vertical tree climb outside the Gothic fence buffer', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      const goal = { x: 145, y: 66, z: 37 }
      const ctx = {
        castle: { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, phase: 'complete' },
        deforest: { tree: {}, pillarGoal: goal }, reachBuild: { until: Date.now() + 60000 }
      }
      bot.entity = { position: { x: 145.5, y: 64, z: 37.5 } }
      bot.pathfinder.goal = goal
      const sync = () => {
        body.movementsFor('deforest', bot, ctx)
        const mov = bot.pathfinder.movements
        assert.equal(mov.strictNoBreak, true)
        return movementsToSettings(mov, registry).allowPlace
      }
      assert.equal(sync(), 'true')
      goal.z++
      assert.equal(sync(), 'false')
      goal.z--
      goal.x = 148
      bot.entity.position.x = 148.5
      assert.equal(sync(), 'false')
    })
  })

  it('keeps Gothic corner walks on the surface beyond the old radial guard', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      const ctx = { step: 'gather', castle: { site: { x: 0, y: 64, z: 0 }, rot: 1, blueprintVersion: 200006, phase: 'complete' } }
      bot.entity = { position: { x: 4, y: 64, z: 6 } }
      body.movementsFor('work', bot, ctx)
      const mov = bot.pathfinder.movements
      assert.equal(mov.strictNoBreak, true)
      assert.equal(mov.canDig, false)
      assert.equal(movementsToSettings(mov, registry).allowPlace, 'false')
      bot.entity.position.x = -20
      body.movementsFor('work', bot, ctx)
      assert.equal(mov.strictNoBreak, false)
    })
  })

  it('h0lo.62 v2: no Baritone placing by the farm (walk the gate, no step blocks over the fence)', () => {
    withBody('baritone', () => {
      const bot = v2Bot()
      const ctx = { castle: null, knownCastles: [], farmBuild: { site: { x: 1000, y: 64, z: 1000 } } }
      const sync = () => { body.movementsFor('work', bot, ctx); return movementsToSettings(bot.pathfinder.movements, registry).allowPlace }
      bot.entity = { position: { x: 1030, y: 64, z: 1004 } }
      assert.equal(sync(), 'false', 'just outside the field fence')
      ctx.step = 'farmbuild'
      assert.equal(sync(), 'false', 'farmbuild crop-cycle/approach walks stay guarded')
      assert.equal(bot.pathfinder.movements.strictNoBreak, true)
      assert.equal(bot.pathfinder.movements.canDig, false)
      ctx.farmBuilderFlight = { stopping: false }
      assert.equal(sync(), 'true', 'a farm builder batch in flight keeps allowPlace')
      ctx.farmBuilderFlight = null
      delete ctx.step
      bot.entity.position = { x: 1060, y: 64, z: 1004 }
      assert.equal(sync(), 'true', 'far from the farm')
    })
  })

  it('v1 (mineflayer body): allow1by1towers untouched near a castle', () => {
    withBody(null, () => {
      const bot = v2Bot()
      bot.pathfinder.movements.allow1by1towers = true
      bot.entity = { position: { x: SITE.x, y: 65, z: SITE.z } }
      body.movementsFor('work', bot, { castle: { site: SITE, rot: 0, blueprintVersion: 3, phase: 'complete' } })
      assert.equal(bot.pathfinder.movements.allow1by1towers, true)
    })
  })
})
