'use strict'

// rest (idkcraft-p4s): with a player near, stroll near the player — never
// wander back to the site trap while the owner stands next to the bot.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const rest = require('../src/behaviours/rest')
const stuck = require('../src/stuck')
const Vec3 = require('vec3')

function pos(x, y, z) {
  return {
    x, y, z,
    distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z),
    clone() { return pos(x, y, z) },
    floored() { return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } },
  }
}

function mockBot() {
  const calls = { setGoal: 0, goals: [] }
  const bot = {
    calls,
    username: 'IdkBot', players: {}, entities: {},
    spawnPoint: pos(0, 64, 0),
    entity: { position: pos(0, 64, 0), onGround: true },
    _moving: false,
    pathfinder: {
      goal: null,
      setGoal: (g, d) => { calls.setGoal++; calls.goals.push(g); bot.pathfinder.goal = g },
      isMoving: () => bot._moving,
    },
    chat: () => {},
  }
  return bot
}

describe('rest near player (idkcraft-p4s)', () => {
  it('strolls near the visible player, not the far site', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '', home: { site: pos(100, 64, 100) } }
    const player = { id: 7, username: 'P', position: pos(5, 64, 0) }
    for (let i = 0; i < 20; i++) {
      rest(bot, ctx, player, {})
      const g = bot.calls.goals[bot.calls.goals.length - 1]
      const dPlayer = Math.hypot(g.x - 5, g.z - 0)
      const dSite = Math.hypot(g.x - 100, g.z - 100)
      assert.ok(dPlayer < dSite, `goal at ${g.x},${g.z} nearer site than player`)
    }
  })

  it('keeps a working Baritone builder at prep when a distant player becomes visible', t => {
    const previous = process.env.BOT_BODY
    t.after(() => {
      if (previous === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previous
    })
    process.env.BOT_BODY = 'baritone'
    const bot = mockBot()
    bot.entity.position = pos(190, 64, 1)
    const ctx = { step: 'rest', work: true, castleWord: { kind: 'stone' },
      castle: { phase: 'prep', site: pos(143, 64, -13), rot: 1, blueprintVersion: 200003 } }
    rest(bot, ctx, { username: 'P', position: pos(302, 65, 29) }, {})
    assert.ok(ctx.restMaterialAt)
    assert.ok(ctx.restAnchorWalk.x < 230)
    assert.equal(ctx.lastGoalKey, 'roam-back:undefined')
    const { x, y, z } = ctx.restAnchorWalk
    bot.entity.position = pos(x + 2, y, z)
    const calls = bot.calls.setGoal
    for (let i = 0; i < 5; i++) rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, calls, 'no random strolls while waiting at the prep entrance')
    ctx.restMaterialAt = Date.now() - 31000
    rest(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'done')
  })

  it('rests on the large fleet work floor without chasing the entrance across walls', t => {
    const previous = process.env.BOT_BODY
    t.after(() => {
      if (previous === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previous
    })
    process.env.BOT_BODY = 'baritone'
    const bot = mockBot()
    const ctx = { step: 'rest', work: true, castleWord: { kind: 'clear' },
      castle: { fleetProject: 23, phase: 'prep', site: pos(143, 64, -13), rot: 1, blueprintVersion: 200006 } }
    bot.entity.position = pos(177, 64, 56)
    rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 0)
    assert.ok(ctx.restMaterialAt)
    bot.entity.position = pos(130, 64, 56)
    rest(bot, ctx, null, {})
    assert.ok(ctx.restAnchorWalk)
    bot.entity.position = pos(176, 64, 46)
    rest(bot, ctx, null, {})
    assert.equal(ctx.lastGoalKey, '')
    assert.equal(ctx.restAnchorWalk, null)
    ctx.restMaterialAt = Date.now() - 31000
    rest(bot, ctx, null, {})
    assert.equal(ctx.stepStatus, 'done')
  })

  it('waits at prep during entrance cooldown and retries there after two failures', t => {
    const previous = process.env.BOT_BODY
    t.after(() => {
      if (previous === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = previous
    })
    process.env.BOT_BODY = 'baritone'
    const bot = mockBot()
    bot.entity.position = pos(205, 71, 17)
    const ctx = { step: 'rest', work: true, home: { site: pos(122, 62, 249) },
      castle: { phase: 'prep', site: pos(143, 64, -13), rot: 1, blueprintVersion: 200006 } }
    const entrance = require('../src/behaviours/castle').entrance(ctx.castle)
    ctx.restAnchorFail = { ...entrance, n: 2, until: Date.now() + 60000 }
    rest(bot, ctx, null, {})
    assert.ok(!ctx.restAnchorWalk)
    ctx.restAnchorFail.until = Date.now() - 1
    rest(bot, ctx, null, {})
    assert.deepEqual(ctx.restAnchorWalk, entrance)
  })

  it('falls back to the site with nobody around', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '', home: { site: pos(100, 64, 100) } }
    rest(bot, ctx, null, {})
    const g = bot.calls.goals[0]
    assert.ok(Math.hypot(g.x - 100, g.z - 100) <= 8, 'goal near site')
  })
})

function key(x, y, z) { return `${x},${y},${z}` }

// 1x1 shaft: solid floor at y=60, solid walls on all 4 sides from 61 up,
// air inside. Bot starts on the floor, the site above and away.
function pitBot() {
  const solids = new Set()
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) solids.add(key(x, 60, z))
  }
  for (let y = 61; y <= 66; y++) {
    solids.add(key(1, y, 0)); solids.add(key(-1, y, 0))
    solids.add(key(0, y, 1)); solids.add(key(0, y, -1))
  }
  const calls = { setGoal: 0, goals: [] }
  const bot = {
    calls,
    username: 'IdkBot', players: {}, entities: {},
    entity: { position: pos(0.5, 61, 0.5), onGround: true },
    inventory: { items: () => [{ name: 'dirt', count: 10 }] },
    _moving: false,
    pathfinder: {
      goal: null,
      setGoal: (g) => { calls.setGoal++; calls.goals.push(g); bot.pathfinder.goal = g },
      isMoving: () => bot._moving,
    },
    blockAt(p) {
      const k = key(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
      const solidCell = solids.has(k)
      return { name: solidCell ? 'dirt' : 'air', position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, boundingBox: solidCell ? 'block' : 'empty' }
    },
    chats: [],
    chat(m) { this.chats.push(String(m)) },
    setControlState(c, v) { (this.controls = this.controls || {})[c] = !!v },
  }
  return bot
}

describe('rest pit climbs to the site (idkcraft-q0h)', () => {
  const recover = require('../src/behaviours/recover')

  it('roam-back wedge carries the site goal, the menu pillars up', async () => {
    // Prod 2026-09-24: 82 min in a pit 4 below the site, recover facts
    // goal=level dist=none — roam-back returned before any detector and the
    // goal-less backstop chose sidestep/wait. 6x7.2: the raise moved to
    // stuck.js fast entry off the roam-back key — rest only walks back.
    const bot = pitBot()
    bot._moving = true // wedged executor claims motion, the body stands still
    const site = { x: 20, y: 65, z: 0 }
    const ctx = {
      work: true, step: 'rest', stepStatus: 'running',
      lastGoalKey: '', home: { site }, brain: null,
      lastPos: { x: 0.5, y: 61, z: 0.5 },
    }
    rest(bot, ctx, null, {})
    assert.match(ctx.lastGoalKey, /^roam-back:/)
    assert.equal(ctx.stuck || null, null, 'no fact from the walk-back itself')
    stuck.countPathReset(ctx, 'stuck')
    stuck.countPathReset(ctx, 'stuck')
    stuck.update(bot, ctx)
    assert.ok(ctx.stuck, 'central raises the wedge')
    assert.equal(ctx.stuck.by, 'roam')
    assert.deepEqual(ctx.stuck.goal, site)
    const facts = recover.recoverFacts(bot, ctx, {}, null)
    assert.equal(facts.goalDy, 4)
    assert.match(recover.recoverText(facts), /goal=high/)
    const decision = await recover.decide(bot, ctx, {}, null)
    assert.equal(decision.action, 'pillar_up')
  })

  it('two gave-ups in rest fail the step and hold new episodes at the point', async () => {
    // Same pit, unclimbable day: episodes must escalate to a failed step,
    // not spin at the same point. Deleting the escalation fails this test
    // (the step stays running and the gate never holds).
    const bot = pitBot()
    const site = { x: 20, y: 65, z: 0 }
    const ctx = {
      work: true, step: 'rest', stepStatus: 'running',
      home: { site }, brain: null,
      stuck: { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' },
    }
    const failedEp = () => {
      ctx.recovery = {
        action: 'sidestep', source: 'fsm', model: null, status: 'failed:no-progress',
        st: null, attempts: 1, fails: 2, repeats: 0, last: null,
        calledPlayer: false, endEpisode: false, lastDy: null, placeError: false,
      }
    }
    failedEp()
    await recover.decide(bot, ctx, {}, null) // first gave-up: counted, step runs on
    assert.equal(ctx.recovery, null)
    assert.equal(ctx.stuck, null)
    assert.equal(ctx.restGaveUps, 1)
    assert.equal(ctx.stepStatus, 'running')
    ctx.stuck = { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' }
    failedEp()
    await recover.decide(bot, ctx, {}, null) // second gave-up: step fails, point marked
    assert.equal(ctx.stepStatus, 'failed:cannot-reach-home')
    assert.ok(ctx.restGaveUpAt, 'gave-up point marked')
    // No new episode at the same point: the shared gate holds ...
    assert.equal(recover.restGaveUpHolds(ctx, bot), true)
    // ... so a wedged roam-back stays silent instead of raising again.
    bot._moving = true
    ctx.lastGoalKey = 'roam-back:undefined'
    ctx.stuckResets = 2
    ctx.roamLastPos = pos(0.5, 61, 0.5)
    const goalsBefore = bot.calls.setGoal
    rest(bot, ctx, null, {})
    assert.equal(ctx.stuck, null)
    assert.equal(bot.calls.setGoal, goalsBefore)
    // Relocation re-arms the detectors.
    bot.entity.position = pos(6.5, 61, 0.5)
    assert.equal(recover.restGaveUpHolds(ctx, bot), false)
    assert.equal(ctx.restGaveUpAt, null)
  })
})

describe('rest gave-up hold lapses online (idkcraft-q0h round 2)', () => {
  const recover = require('../src/behaviours/recover')

  it('a player online lapses the hold, the marker survives for later', () => {
    // Round-1 core-1/body-2: muting every detector at the gave-up point also
    // muted call_player when the owner logged in. Roster presence re-arms.
    const bot = pitBot()
    const ctx = { work: true, step: 'rest', restGaveUpAt: { x: 0.5, y: 61, z: 0.5 } }
    assert.equal(recover.restGaveUpHolds(ctx, bot), true)
    bot.players = { Steve: { username: 'Steve' } }
    assert.equal(recover.restGaveUpHolds(ctx, bot), false, 'online lapses the hold')
    assert.ok(ctx.restGaveUpAt, 'marker kept for the next offline stretch')
    bot.players = {}
    assert.equal(recover.restGaveUpHolds(ctx, bot), true, 'hold resumes when alone')
  })
})

describe('rest gave-up hold calls once (idkcraft-q0h round 3)', () => {
  const recover = require('../src/behaviours/recover')

  it('two online episodes in one pit produce exactly one /tp chat', async () => {
    // Round-2 core-1: the online lapse was permanent — an AFK owner got a
    // /tp line every episode. One episode may ask; then the point holds.
    const bot = pitBot()
    const site = { x: 20, y: 65, z: 0 }
    const ctx = {
      work: true, step: 'rest', stepStatus: 'running',
      home: { site }, brain: null,
      stuck: { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' },
    }
    const failedEp = () => {
      ctx.recovery = {
        action: 'sidestep', source: 'fsm', model: null, status: 'failed:no-progress',
        st: null, attempts: 1, fails: 2, repeats: 0, last: null,
        calledPlayer: false, endEpisode: false, lastDy: null, placeError: false,
      }
    }
    // Two offline gave-ups escalate and mark the point.
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    ctx.stuck = { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' }
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    assert.equal(ctx.stepStatus, 'failed:cannot-reach-home')
    // Owner logs in: one lapse episode runs and asks once ...
    bot.players = { Steve: { username: 'Steve', entity: { id: 7, position: pos(50, 64, 0) } } }
    assert.equal(recover.restGaveUpHolds(ctx, bot), false, 'online lapses the hold')
    ctx.stuck = { by: 'no-displacement', goal: { x: 20, y: 65, z: 0 }, key: 'ticker' }
    failedEp()
    await recover.decide(bot, ctx, {}, null) // MAX_FAILS -> call_player chosen
    assert.equal(ctx.recovery.action, 'call_player')
    recover.run(bot, ctx)
    assert.equal(ctx.recovery.status, 'done')
    await recover.decide(bot, ctx, {}, null) // endEpisode -> gave-up, lapse consumed
    assert.equal(ctx.recovery, null)
    const calls = bot.chats.filter((m) => m.startsWith("I'm stuck at"))
    assert.equal(calls.length, 1, `exactly one /tp chat, got: ${bot.chats.join(' | ')}`)
    // ... then the point holds again even online: no second episode, no chat.
    assert.equal(recover.restGaveUpHolds(ctx, bot), true, 'hold resumes after one call')
    assert.equal(bot.chats.filter((m) => m.startsWith("I'm stuck at")).length, 1)
  })
})

describe('rest lapse consumed without entity range (idkcraft-q0h body-1 follow-up)', () => {
  const recover = require('../src/behaviours/recover')

  it('out-of-range owner: failed call still consumes the lapse', async () => {
    // Round-3 body-1: the lapse used to survive a failed:no-player call, so
    // a far-away online owner re-opened every episode. Any online gave-up
    // while marked now consumes it.
    const bot = pitBot()
    const site = { x: 20, y: 65, z: 0 }
    const ctx = {
      work: true, step: 'rest', stepStatus: 'running',
      home: { site }, brain: null,
      stuck: { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' },
    }
    const failedEp = () => {
      ctx.recovery = {
        action: 'sidestep', source: 'fsm', model: null, status: 'failed:no-progress',
        st: null, attempts: 1, fails: 2, repeats: 0, last: null,
        calledPlayer: false, endEpisode: false, lastDy: null, placeError: false,
      }
    }
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    ctx.stuck = { by: 'roam', goal: { x: 20, y: 65, z: 0 }, key: 'roam-back:undefined' }
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    assert.equal(ctx.stepStatus, 'failed:cannot-reach-home')
    bot.players = { Steve: { username: 'Steve' } } // roster only, no entity
    assert.equal(recover.restGaveUpHolds(ctx, bot), false, 'online lapses the hold')
    ctx.stuck = { by: 'no-displacement', goal: { x: 20, y: 65, z: 0 }, key: 'ticker' }
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    assert.equal(ctx.recovery.action, 'call_player')
    recover.run(bot, ctx)
    assert.equal(ctx.recovery.status, 'failed:no-player')
    await recover.decide(bot, ctx, {}, null)
    assert.equal(ctx.recovery, null, 'gave-up after the failed call')
    assert.deepEqual(bot.chats.filter((m) => m.startsWith("I'm stuck at")), [], 'no chat without a name')
    assert.equal(recover.restGaveUpHolds(ctx, bot), true, 'lapse consumed anyway')
  })
})

describe('rest lapse flag tied to the mark (idkcraft-q0h core-2 follow-up)', () => {
  const recover = require('../src/behaviours/recover')

  it('a pre-mark call does not consume a later mark', async () => {
    // Round-3 core-2/body-2: the flag used to be set by any rest episode
    // that called, so a later offline mark started consumed. Only a gave-up
    // while marked consumes.
    const bot = pitBot()
    bot.players = { Steve: { username: 'Steve', entity: { id: 7, position: pos(50, 64, 0) } } }
    const ctx = {
      work: true, step: 'rest', stepStatus: 'running', brain: null,
      stuck: { by: 'roam', goal: { x: 0, y: 70, z: 0 }, key: 'roam-back:undefined' },
    }
    const failedEp = () => {
      ctx.recovery = {
        action: 'sidestep', source: 'fsm', model: null, status: 'failed:no-progress',
        st: null, attempts: 1, fails: 2, repeats: 0, last: null,
        calledPlayer: false, endEpisode: false, lastDy: null, placeError: false,
      }
    }
    failedEp()
    await recover.decide(bot, ctx, {}, null) // online ep1: calls, gives up, no mark yet
    assert.equal(ctx.recovery.action, 'call_player')
    recover.run(bot, ctx)
    await recover.decide(bot, ctx, {}, null)
    assert.equal(ctx.recovery, null)
    assert.equal(ctx.restGaveUps, 1)
    assert.equal(ctx.restGaveUpAt || null, null)
    assert.equal(ctx.restGaveUpCalled || false, false, 'no mark, no consume')
    // Later, another pit marks offline; the owner login still gets one lapse.
    bot.players = {}
    ctx.stuck = { by: 'roam', goal: { x: 0, y: 70, z: 0 }, key: 'roam-back:undefined' }
    failedEp()
    await recover.decide(bot, ctx, {}, null)
    assert.ok(ctx.restGaveUpAt, 'marked')
    bot.players = { Steve: { username: 'Steve', entity: { id: 7, position: pos(50, 64, 0) } } }
    assert.equal(recover.restGaveUpHolds(ctx, bot), false, 'fresh mark keeps its lapse')
  })
})

describe('rest mark clears on unobserved relocation (idkcraft-q0h core-1 follow-up)', () => {
  const recover = require('../src/behaviours/recover')

  it('teleport out clears mark, flag and counter; return re-arms', () => {
    const bot = pitBot()
    const ctx = {
      work: true, step: 'rest', restGaveUps: 0,
      restGaveUpAt: { x: 0.5, y: 61, z: 0.5 }, restGaveUpCalled: true,
    }
    bot.players = { Steve: { username: 'Steve' } }
    assert.equal(recover.restGaveUpHolds(ctx, bot), true, 'consumed hold mutes online')
    bot.entity.position = pos(30, 70, 30) // clean /tp out, no detector fires
    recover.clearRelocatedRestMark(ctx, bot) // every-tick sampling
    assert.equal(ctx.restGaveUpAt, null)
    assert.equal(ctx.restGaveUpCalled, false)
    assert.equal(ctx.restGaveUps, 0)
    bot.entity.position = pos(0.5, 61, 0.5) // walked back into the same pit
    assert.equal(recover.restGaveUpHolds(ctx, bot), false, 're-entry re-arms the detectors')
  })
})

// Site fallbacks (idkcraft-fny): with nobody around, rest strolls the home
// site (or world spawn) through roam's walk-back branch, re-wrapping plain
// coords as a real Vec3 (GoalFollow.hasChanged needs position.floored()).
function fnyPos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return fnyPos(p.x, p.y, p.z) },
  }
  return p
}

function fnyMockBot({ spawnPoint } = {}) {
  const calls = { setGoal: 0, goals: [] }
  const bot = {
    calls,
    entity: { position: fnyPos(0, 64, 0) },
    pathfinder: {
      setGoal: (goal) => { calls.setGoal++; calls.goals.push(goal) },
      isMoving: () => false,
    },
  }
  if (spawnPoint !== undefined) bot.spawnPoint = spawnPoint
  return bot
}

describe('rest site fallbacks (idkcraft-fny)', () => {
  it('wraps a plain-coords home site in a Vec3 walk-back goal', () => {
    const bot = fnyMockBot()
    const ctx = { home: { site: { x: 10, y: 64, z: 0 } }, lastGoalKey: '' }
    assert.doesNotThrow(() => rest(bot, ctx, null, {}))
    assert.equal(bot.calls.setGoal, 1)
    const g = bot.calls.goals[0]
    assert.equal(g.constructor.name, 'GoalFollow')
    assert.equal(typeof g.entity.position.floored, 'function', 'site must be a real Vec3')
    const f = g.entity.position.floored() // live crash site: used to throw here
    assert.deepEqual({ x: f.x, y: f.y, z: f.z }, { x: 10, y: 64, z: 0 })
  })

  it('passes a Vec3 home site through unwrapped', () => {
    const bot = fnyMockBot()
    const site = new Vec3(10, 64, 0)
    const ctx = { home: { site }, lastGoalKey: '' }
    rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.goals[0].entity.position, site, 'same object, not a copy')
  })

  it('falls back to a plain-coords spawn point without ctx.home', () => {
    const bot = fnyMockBot({ spawnPoint: { x: -10, y: 64, z: 0 } })
    const ctx = { lastGoalKey: '' }
    rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1)
    const g = bot.calls.goals[0]
    assert.equal(g.constructor.name, 'GoalFollow')
    assert.equal(typeof g.entity.position.floored, 'function', 'site must be a real Vec3')
    assert.deepEqual({ x: g.entity.position.x, y: g.entity.position.y, z: g.entity.position.z }, { x: -10, y: 64, z: 0 })
  })

  it('falls back to spawn point when home has no site', () => {
    const bot = fnyMockBot({ spawnPoint: { x: -10, y: 64, z: 0 } })
    const ctx = { home: {}, lastGoalKey: '' }
    rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(typeof bot.calls.goals[0].entity.position.floored, 'function', 'site must be a real Vec3')
  })

  it('passes a Vec3 spawn point through unwrapped', () => {
    const site = new Vec3(-10, 64, 0)
    const bot = fnyMockBot({ spawnPoint: site })
    const ctx = { lastGoalKey: '' }
    rest(bot, ctx, null, {})
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.goals[0].entity.position, site, 'same object, not a copy')
  })

  it('returns silently with no site anywhere', () => {
    const bot = fnyMockBot()
    const ctx = { lastGoalKey: '' }
    assert.doesNotThrow(() => rest(bot, ctx, null, {}))
    assert.equal(bot.calls.setGoal, 0)
    assert.equal(ctx.lastGoalKey, '')
  })

  it('returns silently for a null bot without a home site', () => {
    assert.doesNotThrow(() => rest(null, { lastGoalKey: '' }, null, {}))
    assert.doesNotThrow(() => rest(undefined, {}, null, {}))
  })

  it('registers in BEHAVIOURS under rest', () => {
    const { BEHAVIOURS } = require('../src/index')
    assert.equal(BEHAVIOURS.rest, rest)
  })
})

// NOTE (idkcraft-fny mutant review): dropping `site &&` from the wrap guard
// survives the suite and is equivalent, not a gap — verified by probing:
// the `if (!site) return` above makes a falsy site unreachable there.

describe('rest waits at the castle site while it is open (g0z.23)', () => {
  const castleMod = require('../src/behaviours/castle')

  it('strolls near the castle entrance, not the home site', () => {
    const bot = mockBot()
    const st = { site: { x: 213, y: 64, z: 100 }, rot: 0, phase: 'body' } // 113 from home
    const ctx = { lastGoalKey: '', home: { site: pos(100, 64, 100) }, castle: st }
    rest(bot, ctx, null, {})
    const ent = castleMod.entrance(st)
    const g = bot.calls.goals[0]
    assert.ok(Math.hypot(g.x - ent.x, g.z - ent.z) <= 8, `goal at ${g.x},${g.z}, entrance at ${ent.x},${ent.z}`)
    assert.ok(Math.hypot(g.x - 100, g.z - 100) > 8, `goal at ${g.x},${g.z} near the home site`)
    // At the site the stroll stays within the roam envelope of the entrance.
    bot.entity.position = pos(ent.x + 0.5, ent.y, ent.z + 0.5)
    for (let i = 0; i < 10; i++) {
      rest(bot, ctx, null, {})
      const s = bot.calls.goals[bot.calls.goals.length - 1]
      assert.ok(Math.hypot(s.x - ent.x, s.z - ent.z) <= 8, `stroll at ${s.x},${s.z}`)
    }
  })

  it('a parked or complete castle strolls home as today', () => {
    for (const extra of [{ parked: true }, { phase: 'complete' }]) {
      const bot = mockBot()
      const ctx = { lastGoalKey: '', home: { site: pos(100, 64, 100) }, castle: { site: { x: 213, y: 64, z: 100 }, rot: 0, phase: 'body', ...extra } }
      rest(bot, ctx, null, {})
      const g = bot.calls.goals[0]
      assert.ok(Math.hypot(g.x - 100, g.z - 100) <= 8, `goal at ${g.x},${g.z} for ${JSON.stringify(extra)}`)
    }
  })
})

describe('rest anchor noPath (h0lo.40)', () => {
  it('keeps the home cooldown when spawn also fails', () => {
    const body = process.env.BOT_BODY
    process.env.BOT_BODY = 'baritone'
    try {
      const bot = mockBot()
      bot.entity.position = pos(50, 64, 50)
      const ctx = { home: { site: pos(100, 64, 100) }, step: 'rest', stepStatus: 'running' }
      const tick = () => rest(bot, ctx, null, {})
      tick()
      ctx.lastPathStatus = 'noPath'
      tick()
      ctx.restAnchorFail.until = 0
      tick()
      ctx.lastPathStatus = 'noPath'
      tick()
      const home = ctx.restAnchorFail
      tick()
      ctx.lastPathStatus = 'noPath'
      tick()
      assert.equal(ctx.restAnchorFail.x, 0)
      tick()
      assert.equal(bot.pathfinder.goal, null)
      home.until = 0
      tick()
      assert.equal(ctx.restAnchorWalk.x, 100)
    } finally {
      if (body === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = body
    }
  })

  it('a noPath rest walk stands still instead of re-issuing the goal', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '', home: { site: pos(100, 64, 100) }, step: 'rest', stepStatus: 'running' }
    const orig = console.log
    const body = process.env.BOT_BODY
    console.log = () => {}
    process.env.BOT_BODY = 'baritone'
    try {
      rest(bot, ctx, null, {})
      assert.equal(bot.calls.setGoal, 1)
      ctx.lastPathStatus = 'noPath'
      for (let i = 0; i < 10; i++) rest(bot, ctx, null, {})
      assert.equal(bot.pathfinder.goal, null, 'failing goal dropped')
      assert.equal(bot.calls.setGoal, 2, 'only the clear, no re-issue')
      assert.ok(ctx.restAnchorFail, 'hold latched')
      assert.equal(ctx.stepStatus, 'failed:unreachable', 'rest fails so the arbiter re-picks')
      assert.ok(ctx.restAnchorFail.until - Date.now() <= 30000, 'stand capped at 30 s')
      ctx.restAnchorFail.until = 0
      rest(bot, ctx, null, {})
      assert.equal(bot.calls.setGoal, 3, 'hold is bounded: walks again after it')
      // h0lo.49: the same anchor failing again doubles the stand-in-place hold
      ctx.stepStatus = 'running'
      rest(bot, ctx, null, {})
      assert.equal(ctx.restAnchorFail.n, 1, 'retry must wait for its own path result')
      ctx.lastPathStatus = 'noPath'
      rest(bot, ctx, null, {})
      assert.equal(ctx.restAnchorFail.n, 2)
      assert.ok(ctx.restAnchorFail.until - Date.now() > 30000, 'second hold escalates')
      assert.ok(ctx.restAnchorFail.until - Date.now() <= 120000, 'hold capped at 2 min')
      const { MENU } = require('../src/goal')
      const day = { time: 'day', health: 'ok', food: 'ok' }
      assert.equal(MENU.rest.feasible(day, bot, ctx), false, 'held rest leaves the menu to other work')
      assert.equal(MENU.rest.feasible({ ...day, time: 'night' }, bot, ctx), true)
      assert.equal(MENU.rest.feasible({ ...day, health: 'low' }, bot, ctx), true)
      ctx.restAnchorFail.until = 0
      ctx.lastPathStatus = null
      rest(bot, ctx, null, {})
      const g = bot.pathfinder.goal
      assert.ok(Math.hypot(g.x - 0, g.z - 0) <= 8, `twice-failed home anchor skipped for spawn: ${g.x},${g.z}`)
      // a player-relative stroll failing is not the anchor's failure
      ctx.restAnchorFail = null
      rest(bot, ctx, { id: 7, username: 'P', position: pos(102, 64, 100) }, {})
      ctx.lastPathStatus = 'noPath'
      const n = bot.calls.setGoal
      rest(bot, ctx, null, {})
      assert.equal(ctx.restAnchorFail, null)
      assert.ok(bot.calls.setGoal > n, 'anchor walk issued')
    } finally {
      console.log = orig
      if (body === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = body
    }
  })
})

it('holds optional rest walks after a hostile gate return, then resumes', t => {
  const prior = process.env.BOT_BODY
  process.env.BOT_BODY = 'baritone'
  t.after(() => { if (prior === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prior })
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const bot = mockBot()
  const ctx = { step: 'rest', stepPick: { step: 'rest', source: 'only-option' } }
  require('../src/goal')._applyChoice(bot, ctx, {}, { step: 'gohome', source: 'survival' }, 'rest', false, 'hostiles', '')
  ctx.step = 'rest'
  ctx.home = { site: pos(100, 64, 100) }
  now += 15000
  rest(bot, ctx, null, {})
  assert.equal(bot.pathfinder.goal, null)
  now += 180000
  rest(bot, ctx, null, {})
  assert.ok(bot.pathfinder.goal)
})
