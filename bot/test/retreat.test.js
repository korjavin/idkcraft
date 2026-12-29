'use strict'

// Retreat chain (idkcraft-1tj): alone at low health with a hostile on the
// bot, the vetoed follow must offer retreat/pillar/gohome, never idle.
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { RETREAT_ORDER, feasibleRetreat, chooseRetreat, retreat, pillar, latchedAction } = require('../src/behaviours/retreat')
const { hybridBrain } = require('../src/brain')
const { createTicker, BEHAVIOURS } = require('../src/index')

function pos(x, y, z) {
  return {
    x, y, z,
    distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z),
    clone() { return pos(x, y, z) },
  }
}

function key(x, y, z) { return `${x},${y},${z}` }

// Open field: solid floor y<=63, air above. Pit adds 4 walls at feet+head.
function fieldBot({ items = [], solids = null, entities = {}, home = null, health = 3 } = {}) {
  const ground = solids || new Set()
  if (!solids) {
    for (let x = -4; x <= 4; x++) {
      for (let z = -4; z <= 4; z++) ground.add(key(x, 63, z))
    }
  }
  const calls = { setGoal: 0, goals: [], chats: [] }
  const bot = {
    calls,
    username: 'IdkBot',
    players: {},
    entities,
    health,
    food: 20,
    entity: { position: pos(0.5, 64, 0.5) },
    inventory: { items: () => items },
    blockAt(p) {
      const k = key(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
      const solidCell = ground.has(k)
      return { name: solidCell ? 'dirt' : 'air', position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: solidCell ? 'block' : 'empty' }
    },
    pathfinder: {
      goal: null,
      setGoal: (g) => { calls.setGoal++; calls.goals.push(g); bot.pathfinder.goal = g },
      stop: () => {},
      isMoving: () => false,
      setMovements: () => {},
    },
    setControlState: () => {},
    clearControlStates: () => {},
    getControlState: () => false,
    chat: (l) => { calls.chats.push(String(l)) },
  }
  return bot
}

function zombie(id, x, y, z) {
  return { id, name: 'zombie', type: 'mob', position: pos(x, y, z), isValid: true }
}

function pitSolids() {
  const solids = new Set()
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) solids.add(key(x, 63, z))
  }
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) solids.add(key(dx, 64, dz))
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) solids.add(key(dx, 65, dz))
  return solids
}

function freshCtx(home) {
  return { lastGoalKey: '', stepStatus: null, goalText: null, home: home || null, brain: null }
}

const STATE = { bot_health: 3, hostile_distance: 1.5, nearby_hostiles: 3 }

describe('retreat gates', () => {
  it('rules out protected roof pillars before the first combat attempt, preserving enclosed escapes', () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    bot.entity.position = pos(179.7, 96, 9.5)
    const ctx = { ...freshCtx(), castle: { site: { x: 143, y: 64, z: -13 }, rot: 1, blueprintVersion: 200006, fleetProject: 23, phase: 'build' } }
    assert.deepEqual(feasibleRetreat(bot, ctx, STATE), ['retreat'])
    ctx.enclosedUntil = Date.now() + 5000
    assert.deepEqual(feasibleRetreat(bot, ctx, STATE), ['retreat', 'pillar'])
  })
  it('open field with dirt: retreat and pillar, in owner order', () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), STATE), ['retreat', 'pillar'])
  })
  it('respects a protected pillar refusal at the same spot and retries after moving away', () => {
    const recover = require('../src/behaviours/recover')
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const ctx = freshCtx()
    recover.noteRecoverFail(ctx, bot.entity.position, 'pillar_up', 'failed:place-protected')
    assert.deepEqual(feasibleRetreat(bot, ctx, STATE), ['retreat'])
    bot.entity.position = pos(10, 64, 0)
    recover.resetRecoverStreaksIfMoved(ctx, bot.entity.position)
    assert.deepEqual(feasibleRetreat(bot, ctx, STATE), ['retreat', 'pillar'])
  })
  it('pit walls shut flee: pillar only', () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], solids: pitSolids(), entities: { 1: zombie(1, 1.5, 64, 0) } })
    bot.entity.position = pos(0.5, 64, 0.5)
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), STATE), ['pillar'])
  })
  it('cave ceiling: pillar stays offered and digs into the ceiling (prod 2026-11-20 cave deaths)', async () => {
    const solids = pitSolids()
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) solids.add(key(x, 66, z))
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], solids, entities: { 1: zombie(1, 1.5, 64, 0) } })
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), STATE), ['pillar'])
    const ctx = freshCtx()
    const r = await chooseRetreat(null, bot, ctx, STATE)
    assert.equal(r.action, 'pillar')
    assert.equal(ctx.recovery.action, 'dig_pillar')
  })
  it('no scaffold shuts pillar; built close home opens gohome', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), STATE), ['retreat'])
    const home = { site: { x: 10, y: 64, z: 0 }, built: true }
    assert.deepEqual(feasibleRetreat(bot, freshCtx(home), STATE), ['retreat', 'gohome'])
  })
  it('far or unbuilt home stays shut; far hostile shuts flee', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    const far = { site: { x: 200, y: 64, z: 0 }, built: true }
    assert.deepEqual(feasibleRetreat(bot, freshCtx(far), STATE), ['retreat'])
    const raw = { site: { x: 10, y: 64, z: 0 }, built: false }
    assert.deepEqual(feasibleRetreat(bot, freshCtx(raw), STATE), ['retreat'])
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), { ...STATE, hostile_distance: 10 }), [])
  })
  it('players online: chain refuses (normal flow owns)', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const r = await chooseRetreat(null, bot, freshCtx(), { ...STATE, distance_to_player: 4 })
    assert.equal(r, null)
  })
})

describe('retreat chain', () => {
  function askBrain(answers) {
    const calls = []
    return {
      calls,
      source: 'laya',
      async ask({ criteria }) {
        calls.push(Object.keys(criteria))
        return answers[Math.min(calls.length - 1, answers.length - 1)]
      },
    }
  }
  it('single option asks nothing (only-option)', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], solids: pitSolids(), entities: { 1: zombie(1, 1.5, 64, 0) } })
    bot.entity.position = pos(0.5, 64, 0.5)
    const brain = askBrain([])
    const ctx = freshCtx()
    const r = await chooseRetreat(brain, bot, ctx, STATE)
    assert.deepEqual(r, { action: 'pillar', source: 'only-option', model: null })
    assert.equal(brain.calls.length, 0)
    assert.equal(ctx.recovery.action, 'pillar_up')
    assert.equal(ctx.recovery.status, 'running')
    assert.ok(bot.calls.chats.some((l) => l.startsWith('retreating: pillaring up')))
  })
  it('yes/no chain in owner order: no then pillar', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain(['no', 'pillar'])
    const r = await chooseRetreat(brain, bot, freshCtx(), STATE)
    assert.equal(r.action, 'pillar')
    assert.equal(r.source, 'laya')
    assert.deepEqual(brain.calls[0], ['retreat', 'no'])
    assert.deepEqual(brain.calls[1], ['pillar', 'no'])
  })
  it('all declined: null once, then silent without re-asking', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain(['no'])
    const ctx = freshCtx()
    assert.equal(await chooseRetreat(brain, bot, ctx, STATE), null)
    assert.equal(brain.calls.length, 2) // retreat? no; pillar? no (gohome infeasible)
    assert.equal(await chooseRetreat(brain, bot, ctx, STATE), null)
    assert.equal(brain.calls.length, 2) // stamped: no re-ask, situation unchanged
    // Same-bucket drift (hp 3->5, hd 1.5->1.9): still no re-ask.
    assert.equal(await chooseRetreat(brain, bot, ctx, { ...STATE, bot_health: 5, hostile_distance: 1.9 }), null)
    assert.equal(brain.calls.length, 2)
  })
  it('0ay: a healthy decline keys its own bucket, never silencing the low-hp leg', async () => {
    // Revmux 0ay round 1 (major): the under-fire leg calls the chain at
    // any hp — without a separate bucket a high-hp 'no' would stamp '3-5'
    // and permanently block a later real low-hp ask.
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain(['no', 'no', 'pillar', 'pillar'])
    const ctx = freshCtx()
    const high = { bot_health: 19, hostile_distance: 1.5, nearby_hostiles: 3 }
    assert.equal(await chooseRetreat(brain, bot, ctx, high), null)
    assert.equal(brain.calls.length, 2)
    assert.ok(ctx.retreatAskedKey.startsWith('6-20:'), `own bucket: ${ctx.retreatAskedKey}`)
    const low = { bot_health: 4, hostile_distance: 1.5, nearby_hostiles: 3 }
    const r = await chooseRetreat(brain, bot, ctx, low)
    assert.equal(r && r.action, 'pillar', 'low-hp re-asks despite the healthy decline')
    assert.equal(brain.calls.length, 4)
  })
  it('0ay round 2: the 5.5-5.99 band buckets low (raw hp, like isHard)', async () => {
    // Math.round would read 6 here and take the healthy premise/bucket on
    // a genuine veto-leg ask; the branch must match isHard's raw < 6.
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain(['no', 'no'])
    const ctx = freshCtx()
    const band = { bot_health: 5.7, hostile_distance: 1.5, nearby_hostiles: 3 }
    assert.equal(await chooseRetreat(brain, bot, ctx, band), null)
    assert.ok(ctx.retreatAskedKey.startsWith('3-5:'), `low bucket: ${ctx.retreatAskedKey}`)
    const over = { bot_health: 6.0, hostile_distance: 1.5, nearby_hostiles: 3 }
    assert.equal(await chooseRetreat(brain, bot, ctx, over), null)
    assert.ok(ctx.retreatAskedKey.startsWith('6-20:'), `healthy bucket: ${ctx.retreatAskedKey}`)
    assert.equal(brain.calls.length, 4, 'band and over re-ask (different buckets)')
  })
  it('invalid label continues the chain with a disagree note', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const errs = []
    const orig = console.error
    console.error = (m) => { errs.push(String(m)) }
    try {
      const brain = askBrain(['fight', 'pillar'])
      const r = await chooseRetreat(brain, bot, freshCtx(), STATE)
      assert.equal(r.action, 'pillar')
      assert.ok(errs.some((e) => e.includes('brain disagree') && e.includes('reason=retreat')))
    } finally {
      console.error = orig
    }
  })
  it('dead brain (every ask throws): fsm-fallback pick, unstamped', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const dead = { source: 'laya', async ask() { throw new Error('timeout') } }
    const ctx = freshCtx()
    const r1 = await chooseRetreat(dead, bot, ctx, STATE)
    assert.deepEqual(r1, { action: 'retreat', source: 'fsm-fallback', model: null })
    assert.equal(ctx.retreatAskedKey, undefined) // unasked: retry next tick
    const r2 = await chooseRetreat(dead, bot, freshCtx(), STATE)
    assert.equal(r2.action, 'retreat')
  })
  it('stub brain (no ask): first feasible, source fsm', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const r = await chooseRetreat({ source: 'stub' }, bot, freshCtx(), STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'fsm', model: null })
  })
  it('ongoing pick holds without re-asking', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain(['retreat'])
    const ctx = freshCtx()
    const r1 = await chooseRetreat(brain, bot, ctx, STATE)
    assert.equal(r1.action, 'retreat')
    assert.equal(brain.calls.length, 1)
    ctx.stepStatus = 'running'
    const r2 = await chooseRetreat(brain, bot, ctx, STATE)
    assert.equal(r2.action, 'retreat')
    assert.equal(r2.source, 'laya') // the stored pick origin, not a fallback
    assert.deepEqual(ctx.retreat, { action: 'retreat', source: 'laya', model: 'laya' })
    assert.equal(brain.calls.length, 1) // held, not re-asked
  })
  it('just-failed gohome excludes itself from the next menu', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const home = { site: { x: 10, y: 64, z: 0 }, built: true }
    // Decline everything: with gohome in the menu the chain would ask it
    // third and pick it; excluded, the chain ends after two questions.
    const brain = askBrain(['no', 'no', 'gohome'])
    const ctx = freshCtx(home)
    ctx.retreat = { action: 'gohome', source: 'laya', model: 'laya' }
    ctx.stepStatus = 'failed:cannot-reach-home'
    const r = await chooseRetreat(brain, bot, ctx, STATE)
    assert.equal(r, null)
    assert.equal(brain.calls.length, 2) // retreat? no; pillar? no (gohome never asked)
    assert.equal(ctx.retreatFailed, 'gohome')
  })
  it('just-failed option leaves the model menu while an alternative stands', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })
    const brain = askBrain([])
    const ctx = freshCtx()
    ctx.retreatFailed = 'pillar'
    const r = await chooseRetreat(brain, bot, ctx, STATE)
    assert.equal(r.action, 'retreat') // pillar excluded, retreat the only option: no ask
    assert.equal(brain.calls.length, 0)
  })

  it('dispatches the home alternative after a pillar finishes under the same threat', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 7.2, 64, 0.5) } })
    const ctx = freshCtx({ site: { x: -7, y: 64, z: 0 }, built: true })
    const state = { ...STATE, hostile_distance: 6.7 }
    const brain = askBrain(['pillar'])
    assert.equal((await chooseRetreat(brain, bot, ctx, state)).action, 'pillar')
    ctx.recovery.st = { phase: 'place', placed: true, startFloor: 63 }
    BEHAVIOURS.pillar(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    assert.equal(ctx.recovery, null)
    assert.equal(latchedAction(ctx), null)

    for (let tick = 0; tick < 20; tick++) {
      const decision = await chooseRetreat(brain, bot, ctx, state)
      assert.equal(decision?.action, 'gohome')
      BEHAVIOURS[decision.action](bot, ctx, null, state)
    }
    assert.ok(bot.calls.goals.some(Boolean), 'the next leg actually issues a walk')
  })

  it('holds a starting or running owned pillar and starts a fresh one if it is still the only escape', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const ctx = freshCtx()
    const state = { ...STATE, hostile_distance: 6.7 }
    assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
    const first = ctx.recovery
    for (const status of ['starting', 'running']) {
      first.status = status
      assert.equal(latchedAction(ctx), 'pillar')
      assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
      assert.equal(ctx.recovery, first)
    }
    ctx.stepStatus = 'done' // the live owned primitive is the source of truth
    assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
    assert.equal(ctx.recovery, first)
    first.status = 'done' // the chooser can see completion before the wrapper
    assert.equal(latchedAction(ctx), null)
    assert.equal((await chooseRetreat(null, bot, ctx, state)).source, 'only-option')
    assert.notEqual(ctx.recovery, first)
    assert.equal(ctx.recovery.action, 'pillar_up')
    assert.equal(ctx.recovery.status, 'running')
  })

  it('expires a missing pillar with an accurate reason and preserves shelter or adopted recovery', async () => {
    for (const foreign of [null, { action: 'pillar_up', source: 'shelter', status: 'running' },
      { action: 'dig_step', source: 'fsm', status: 'running' }]) {
      const items = [{ name: 'dirt', count: 5 }]
      const bot = fieldBot({ items })
      const ctx = freshCtx()
      const state = { ...STATE, hostile_distance: 6.7 }
      assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
      if (!foreign) items.length = 0
      ctx.recovery = foreign
      assert.equal(latchedAction(ctx), null)
      BEHAVIOURS.pillar(bot, ctx)
      assert.equal(ctx.stepStatus, 'failed:pillar-no-recovery')
      for (let tick = 0; tick < 3; tick++) {
        assert.equal(await chooseRetreat(null, bot, ctx, state), null)
        assert.equal(ctx.retreatLatch, null)
        assert.equal(ctx.recovery, foreign)
      }
    }
  })

  it('lets an urgent pillar replace a terminal recovery outside a stuck flow', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const ctx = freshCtx()
    const old = { action: 'pillar_up', source: 'shelter', status: 'done' }
    ctx.recovery = old
    assert.equal((await chooseRetreat(null, bot, ctx, { ...STATE, hostile_distance: 6.7 })).action, 'pillar')
    assert.notEqual(ctx.recovery, old)
    assert.equal(ctx.recovery.status, 'running')
  })

  it('releases an abandoned retreat pillar while retaining a pillar adopted by stuck recovery', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const state = { ...STATE, hostile_distance: 6.7 }
    for (const stuck of [null, { cause: 'test-adoption' }]) {
      const ctx = freshCtx()
      assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
      const rec = ctx.recovery
      ctx.retreat = null // another dispatch takes ownership
      ctx.stuck = stuck
      assert.equal(latchedAction(ctx), null)
      assert.equal(ctx.recovery, stuck ? rec : null)
      if (stuck) assert.equal(await chooseRetreat(null, bot, ctx, state), null)
      assert.equal(ctx.recovery, stuck ? rec : null)
    }
  })

  it('lets an abandoned pillar interaction settle before a replacement starts', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const state = { ...STATE, hostile_distance: 6.7 }
    for (const inFlight of ['digInFlight', 'placeInFlight']) {
      const ctx = freshCtx()
      assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
      const rec = ctx.recovery
      ctx.retreat = null
      rec.st = { [inFlight]: true }
      assert.equal(latchedAction(ctx), null)
      assert.equal(await chooseRetreat(null, bot, ctx, state), null)
      assert.equal(ctx.recovery, rec)
      rec.st[inFlight] = false
      assert.equal((await chooseRetreat(null, bot, ctx, state)).action, 'pillar')
      assert.notEqual(ctx.recovery, rec)
    }
  })
})

describe('retreat behaviours', () => {
  it('flee: far hostile is done; no position fails loudly', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 20, 64, 0) } })
    const ctx = freshCtx()
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'done')
    const blind = fieldBot({})
    blind.entity = null
    const ctx2 = freshCtx()
    retreat(blind, ctx2)
    assert.equal(ctx2.stepStatus, 'failed:retreat-no-pos')
    assert.equal(ctx2.retreatFailed, 'retreat')
  })
  it('flee: own no-path turns sideways, then fails loudly; foreign no-path is ignored', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    const ctx = freshCtx()
    ctx.lastGoalKey = 'retreat:1'
    ctx.lastPathStatus = 'noPath'
    // prod 2026-11-20: the away goal noPathed in a cave and the bot turned back to fight.
    for (const k of ['retreat:1:1', 'retreat:1:2']) {
      retreat(bot, ctx)
      assert.equal(ctx.stepStatus, 'running')
      assert.equal(ctx.lastGoalKey, k)
      const g = bot.calls.goals[bot.calls.goals.length - 1]
      assert.ok(Math.abs(g.z) >= 3 && Math.hypot(g.x - 2, g.z) > 4, `sideways (standable cell inside the field), never toward the mob: ${g.x},${g.z}`)
      ctx.lastPathStatus = 'noPath'
    }
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'failed:retreat-no-path')
    assert.equal(ctx.retreatFailed, 'retreat')
    const foreign = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    const ctx2 = freshCtx()
    ctx2.lastGoalKey = 'fight:1'
    ctx2.lastPathStatus = 'noPath'
    retreat(foreign, ctx2)
    assert.equal(ctx2.stepStatus, 'running') // not our goal: keep trying
  })
  it('flee: near hostile sets the away goal and runs', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    const ctx = freshCtx()
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.setGoal, 1)
    const g = bot.calls.goals[0]
    assert.ok(g.x < 0.5, `away from the hostile at +x, got x=${g.x}`) // bot x=0.5, hostile x=2
  })
  it('pillar wrapper mirrors rec.status to the step', () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    const own = (status, st) => {
      const retreat = { action: 'pillar', source: 'laya', model: 'laya' }
      return { recovery: { action: 'pillar_up', status, st, retreatOwner: retreat }, stepStatus: 'running', retreat }
    }
    // A placed prim already verified: the wrapper maps, not recomputes.
    const done = own('running', { phase: 'place', placed: true, startFloor: 63 })
    pillar(bot, done)
    assert.equal(done.stepStatus, 'done')
    assert.equal(done.recovery, null) // terminal: stuck detectors back on
    const failed = own('failed:no-scaffold')
    pillar(bot, failed)
    assert.equal(failed.stepStatus, 'failed:pillar-no-scaffold')
    assert.equal(failed.retreatFailed, 'pillar')
    assert.equal(failed.recovery, null) // terminal: later stuck episodes start clean
    const running = own('running', null)
    pillar(bot, running)
    assert.equal(running.stepStatus, 'running')
    assert.ok(running.recovery) // live episode keeps owning it
  })
  it('pillar wrapper keeps an adopted episode (no retreat ownership)', () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }] })
    // A stuck flow adopted the prim and cleared ctx.retreat first: terminal
    // verdict maps, but the episode belongs to recover now.
    const adopted = { recovery: { action: 'pillar_up', status: 'failed:no-scaffold' }, stepStatus: 'running', retreat: null }
    pillar(bot, adopted)
    assert.equal(adopted.stepStatus, 'failed:pillar-no-scaffold')
    assert.ok(adopted.recovery)
  })
  it('registers in BEHAVIOURS under retreat and pillar', () => {
    assert.equal(BEHAVIOURS.retreat, retreat)
    assert.equal(BEHAVIOURS.pillar, pillar)
  })
})

describe('veto path ownership (live 1tj)', () => {
  it('interleaved work step ends the episode: next veto re-chains', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) }, health: 3 })
    bot.players = {}
    const answers = ['no', 'pillar', 'no', 'pillar']
    let asks = 0
    let chainAsks = 0
    const remote = {
      name: 'laya',
      source: 'laya',
      async decide() { return { action: 'follow', sprint: false, source: 'laya' } },
      // The goal menu asks through the same remote on tick 2: count only
      // the retreat chain's questions (retreat/pillar/gohome vs no).
      async ask({ criteria }) {
        asks++
        if (criteria && (criteria.retreat || criteria.pillar || criteria.gohome)) chainAsks++
        return answers[Math.min(asks - 1, answers.length - 1)]
      },
    }
    const brain = hybridBrain(remote)
    const ticker = createTicker({ bot, brain, tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    // Tick 1: veto -> chain asks retreat (no) then pillar (yes).
    const r1 = await ticker.tick()
    assert.equal(r1.decision.action, 'pillar')
    assert.equal(chainAsks, 2)
    // Tick 2: healthy, no hostile: the goal arbiter takes the tick (rest),
    // which must release the pillar episode.
    bot.health = 20
    bot.entities = {}
    const r2 = await ticker.tick()
    assert.ok(r2.decision.action !== 'pillar' && r2.decision.action !== 'retreat')
    // Tick 3: low health + hostile again: a FRESH chain (2 more asks),
    // never a hold of the tick-1 pick.
    bot.health = 3
    bot.entities = { 1: zombie(1, 2, 64, 0) }
    const r3 = await ticker.tick()
    assert.equal(r3.decision.action, 'pillar')
    assert.equal(chainAsks, 4)
  })
})

describe('goal shortcut (live 1tj follow-up)', () => {
  it('lapsed veto holds the latched leg, then re-decides past expiry', async () => {
    // No dirt: the chain can only pick retreat (no asks anywhere).
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) }, health: 3 })
    bot.players = {}
    const decides = ['idle', 'follow', 'idle', 'idle']
    let n = 0
    const remote = {
      name: 'laya',
      source: 'laya',
      async decide() { n++; return { action: decides[Math.min(n - 1, decides.length - 1)], sprint: false, source: 'laya' } },
      async ask({ criteria }) {
        const keys = Object.keys(criteria || {})
        if (keys.includes('retreat') || keys.includes('pillar') || keys.includes('gohome')) {
          throw new Error('chain must not ask: retreat is the only option')
        }
        return keys[0] // any valid menu label; the point is a real re-decide
      },
    }
    const brain = hybridBrain(remote)
    const ticker = createTicker({ bot, brain, tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    // Tick 0: model idle (no veto) -> goal arbiter sets its text and step.
    // HP drifts 3->4->5 across ticks (same veto window, same key bucket):
    // the ticker caches identical states, so each tick needs fresh facts.
    // The zombie starts out of the 8-block gate: low hp alone never retreats.
    bot.entities[1].position = pos(9.5, 64, 0)
    const r0 = await ticker.tick()
    assert.ok(r0.decision.action !== 'retreat')
    bot.entities[1].position = pos(2, 64, 0)
    // Tick 1: model follow -> veto -> only-option retreat pick, owns the step.
    bot.health = 4
    const r1 = await ticker.tick()
    assert.equal(r1.decision.action, 'retreat')
    // Tick 2: model idle again (veto lapsed), hp 5 with the zombie
    // adjacent: hysteresis (vmzq.49) holds the latched leg instead of
    // re-picking work into the same zombie (run8 15:52 died there).
    bot.health = 5
    const r2 = await ticker.tick()
    assert.equal(r2.decision.action, 'retreat')
    // Tick 3: past latch expiry the arbiter re-decides (the 1tj release
    // property), never re-issues the stale leg.
    bot._tickerCtx.retreatLatch.until = Date.now() - 1
    bot.entities[1].position = pos(9.5, 64, 0) // low hp retreats from any near mob: re-decide needs it gone
    const r3 = await ticker.tick()
    assert.ok(r3.decision.action !== 'retreat', `expired latch re-issued retreat: ${r3.decision.action}`)
  })
})

describe('veto path acceptance (1tj)', () => {
  it('low health + hostile adjacent + noplayer: retreat, never idle', async () => {
    const bot = fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) }, health: 3 })
    bot.players = {}
    bot.inventory = { items: () => bot._items || [{ name: 'dirt', count: 5 }] }
    bot._items = [{ name: 'dirt', count: 5 }]
    const remote = {
      name: 'laya',
      source: 'laya',
      async decide() { return { action: 'follow', sprint: false, source: 'laya' } },
      async ask() { return 'pillar' },
    }
    const brain = hybridBrain(remote)
    // Alone means autonomous work mode: with nobody on the roster the
    // cost-guard idle branch (no brain call at all) would park the tick
    // before the veto path. autonomous opts the tick into working alone.
    const ticker = createTicker({ bot, brain, tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'pillar')
    assert.equal(r.decision.source, 'laya')
  })
})

describe('retreat empty menu (idkcraft-h13)', () => {
  it('no feasible option: null, stale pick cleared', async () => {
    // Boxed with no scaffold, hostile far, no home: feasibleRetreat is []
    // and the chain must say null (caller falls through to goal.decide),
    // clearing any stale pick instead of holding a dead escape.
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    assert.deepEqual(feasibleRetreat(bot, freshCtx(), { ...STATE, hostile_distance: 10 }), [])
    const ctx = freshCtx()
    ctx.retreat = { action: 'retreat', source: 'laya', model: 'laya' }
    const r = await chooseRetreat(null, bot, ctx, { ...STATE, hostile_distance: 10 })
    assert.equal(r, null)
    assert.equal(ctx.retreat, null)
    assert.equal(await chooseRetreat(null, bot, ctx, { ...STATE, hostile_distance: 10 }), null)
  })
})

describe('retreat chain edges (idkcraft-h13)', () => {
  function askBrain(answers) {
    const calls = []
    return {
      calls,
      source: 'laya',
      async ask({ criteria }) {
        calls.push(Object.keys(criteria))
        return answers[Math.min(calls.length - 1, answers.length - 1)]
      },
    }
  }
  const armed = () => fieldBot({ items: [{ name: 'dirt', count: 5 }], entities: { 1: zombie(1, 2, 64, 0) } })

  it('brain without source or name answers as model', async () => {
    const r = await chooseRetreat({ async ask() { return 'retreat' } }, armed(), freshCtx(), STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'model', model: 'model' })
  })

  it('brain with name only answers under its name', async () => {
    const brain = { name: 'jev', async ask() { return 'retreat' } }
    const r = await chooseRetreat(brain, armed(), freshCtx(), STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'jev', model: 'jev' })
  })

  it('failed single option is still the only option', async () => {
    // Exclusion needs an alternative: with one feasible option the failed
    // label stays askable and the chain asks nothing.
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } }) // retreat only
    const brain = askBrain([])
    const ctx = freshCtx()
    ctx.retreatFailed = 'retreat'
    const r = await chooseRetreat(brain, bot, ctx, STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'only-option', model: null })
    assert.equal(brain.calls.length, 0)
  })

  it('null brain picks the first feasible, source fsm', async () => {
    const r = await chooseRetreat(null, armed(), freshCtx(), STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'fsm', model: null })
  })

  it('sourceless ongoing pick holds as retreat', async () => {
    const brain = askBrain([])
    const ctx = freshCtx()
    ctx.retreat = { action: 'retreat' }
    ctx.stepStatus = 'running'
    const r = await chooseRetreat(brain, armed(), ctx, STATE)
    assert.deepEqual(r, { action: 'retreat', source: 'retreat', model: null })
    assert.equal(brain.calls.length, 0)
  })

  it('cross-bucket situation re-asks, unknown buckets stamp', async () => {
    const bot = armed()
    const brain = askBrain(['no'])
    const ctx = freshCtx()
    assert.equal(await chooseRetreat(brain, bot, ctx, STATE), null)
    assert.equal(brain.calls.length, 2)
    // hp 3->1 and hd 1.5->5 cross buckets: a new situation, re-asked.
    const drift = { bot_health: 1, hostile_distance: 5, nearby_hostiles: 3 }
    assert.equal(await chooseRetreat(brain, bot, ctx, drift), null)
    assert.equal(brain.calls.length, 4, 'new bucket re-asks')
    // Unknown health and distance stamp under '?' buckets and hold.
    const home = { site: { x: 10, y: 64, z: 0 }, built: true }
    const ctx2 = freshCtx(home)
    const brain2 = askBrain(['no'])
    assert.equal(await chooseRetreat(brain2, bot, ctx2, {}), null)
    assert.equal(brain2.calls.length, 2, 'pillar? no; gohome? no')
    assert.equal(await chooseRetreat(brain2, bot, ctx2, {}), null)
    assert.equal(brain2.calls.length, 2, 'unknown-bucket stamp holds')
  })

  it('null ctx with empty menu returns null', async () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    const r = await chooseRetreat(null, bot, null, { ...STATE, hostile_distance: 10 })
    assert.equal(r, null)
  })
})

describe('retreat flee edges (idkcraft-h13)', () => {
  it('stacked hostile still flees along +x', () => {
    // dx === 0 && dz === 0 (mob inside the body): the run picks +x
    // instead of dividing by zero.
    const bot = fieldBot({ entities: { 1: zombie(1, 0.5, 64, 0.5) } })
    const ctx = freshCtx()
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.setGoal, 1)
    assert.ok(bot.calls.goals[0].x > 0.5, `away along +x, got x=${bot.calls.goals[0].x}`)
    assert.ok(Number.isFinite(bot.calls.goals[0].x), 'no NaN from 0/0')
  })

  it('moving on the live away goal does not re-issue', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    bot.pathfinder.isMoving = () => true
    const ctx = freshCtx()
    ctx.lastGoalKey = 'retreat:1'
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.setGoal, 0, 'live goal keeps running')
  })

  it('throwing isMoving re-issues the away goal', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    bot.pathfinder.isMoving = () => { throw new Error('no driver') }
    const ctx = freshCtx()
    ctx.lastGoalKey = 'retreat:1'
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
    assert.equal(bot.calls.setGoal, 1, 'stationary default re-issues')
  })

  it('throwing setGoal still runs', () => {
    const bot = fieldBot({ entities: { 1: zombie(1, 2, 64, 0) } })
    bot.pathfinder.setGoal = () => { throw new Error('no driver') }
    const ctx = freshCtx()
    retreat(bot, ctx)
    assert.equal(ctx.stepStatus, 'running')
  })
})

describe('taking-fire retreat (0ay)', () => {
  // Alone + hurt + unreachable-close hostile: the FSM idles and the bot
  // dies standing (prod 11:50) — the same chain runs instead. No dirt and
  // no home here, so retreat is the only option and no model is asked.
  let origLog
  let logs
  beforeEach(() => {
    origLog = console.log
    logs = []
    console.log = (line) => { logs.push(String(line)) }
  })
  afterEach(() => { console.log = origLog })

  function idleRemote() {
    return {
      name: 'laya',
      source: 'laya',
      async decide() { return { action: 'idle', sprint: false, source: 'laya' } },
      async ask() { throw new Error('chain must not ask: retreat is the only option') },
    }
  }
  function fireBot(health, items = []) {
    // Mob at ~4.5 blocks: beyond the latch melee override (a written-off
    // mob in swing reach reports reachable) but inside the retreat menu
    // (<=6) and the under-fire gate (<=8) — the prod 11:50 shape.
    // Field widened to x=5 so the mob stands on ground (2pkm: a mob over
    // air reads airborne and fight writes it off without a pursuit).
    const solids = new Set()
    for (let x = -4; x <= 5; x++) for (let z = -4; z <= 4; z++) solids.add(key(x, 63, z))
    const bot = fieldBot({ solids, entities: { 1: zombie(1, 5, 64, 0) }, health, items })
    bot.players = {}
    return bot
  }

  it('keeps V2 escaping fresh skeleton fire just outside melee pursuit range', async (t) => {
    const old = process.env.BOT_BODY
    t.after(() => {
      if (old === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = old
    })
    process.env.BOT_BODY = 'baritone'
    const bot = fireBot(20)
    bot.entities[1] = { ...zombie(1, 9, 64, 0.5), name: 'skeleton' }
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    assert.notEqual((await ticker.tick()).decision.source, 'ranged')
    bot.health = 5
    const { decision } = await ticker.tick()
    assert.equal(decision.source, 'ranged')
    assert.ok(['digin', 'retreat'].includes(decision.action))
  })

  it('hurt + unreachable-close + nobody: retreats, never stands', async () => {
    const bot = fireBot(20)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick() // hp 20: arms lastTickHp, goal arbiter acts
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1 // fight wrote the mob off: unreachable
    bot.health = 19 // hurt lands between ticks
    const r = await ticker.tick()
    assert.equal(typeof ctx.lastHurtAt, 'number', 'hp drop stamps taking-fire')
    // Unreachable shooter: cover (digin) leads the menu (prod 2026-11-20).
    assert.equal(r.decision.action, 'digin')
    assert.ok(logs.some((l) => l.includes('taking-fire:')), `engage logged, got: ${logs.join(' | ')}`)
    ticker.destroy()
  })

  it('no hurt + unreachable: no retreat (quiet shadows are not fled)', async () => {
    const bot = fireBot(20)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1
    const r = await ticker.tick() // hp flat: no stamp
    assert.equal(ctx.lastHurtAt, undefined)
    assert.ok(r.decision.action !== 'retreat' && r.decision.action !== 'pillar', `stood down: ${r.decision.action}`)
    assert.ok(!logs.some((l) => l.includes('taking-fire:')), 'no engage log without hurt')
    ticker.destroy()
  })

  it('hurt + reachable: the fight path owns the tick, not the chain', async () => {
    const bot = fireBot(20)
    const remote = idleRemote()
    remote.decide = async () => ({ action: 'fight', sprint: false, source: 'laya' })
    const ticker = createTicker({ bot, brain: hybridBrain(remote), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    bot.health = 19 // hurt, but the mob was never written off: reachable
    const origFight = BEHAVIOURS.fight
    let fightRan = 0
    BEHAVIOURS.fight = () => { fightRan++ }
    try {
      const r = await ticker.tick()
      assert.equal(r.decision.action, 'fight')
      assert.equal(fightRan, 1)
    } finally {
      BEHAVIOURS.fight = origFight
      ticker.destroy()
    }
  })

  it('hurt + unreachable + visible player: no retreat (alone-only, like the veto leg)', async () => {
    const bot = fireBot(20)
    bot.players = { P: { username: 'P', entity: { position: pos(10, 64, 0) } } }
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1
    bot.health = 19
    const r = await ticker.tick()
    assert.ok(r.decision.action !== 'retreat' && r.decision.action !== 'pillar', `stood down: ${r.decision.action}`)
    assert.ok(!logs.some((l) => l.includes('taking-fire:')), 'no engage log with a player visible')
    ticker.destroy()
  })

  it('stale hurt + unreachable: no retreat (fire must be fresh)', async () => {
    const bot = fireBot(20)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1
    ctx.lastHurtAt = Date.now() - 60000 // an old wound, no fresh drop
    const r = await ticker.tick() // hp flat 20: no re-stamp
    assert.ok(r.decision.action !== 'retreat' && r.decision.action !== 'pillar', `stood down: ${r.decision.action}`)
    assert.ok(!logs.some((l) => l.includes('taking-fire:')), 'no engage log on stale hurt')
    ticker.destroy()
  })

  it('low hp + model fight + unreachable + hurt: the divert still retreats (fatal phase)', async () => {
    // Revmux 0ay round 1 (major): without the work-gate divert a fight
    // answer skips the whole work block and the give-up branch shadows
    // nobody — standing under fire exactly when hp is lowest.
    const bot = fireBot(5)
    const remote = idleRemote()
    remote.decide = async () => ({ action: 'fight', sprint: false, source: 'laya' })
    const ticker = createTicker({ bot, brain: hybridBrain(remote), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    const origFight = BEHAVIOURS.fight
    let fightRan = 0
    BEHAVIOURS.fight = () => { fightRan++ }
    try {
      await ticker.tick() // hp 5, mob not adjacent: low hp retreats even before a fresh hit
      assert.equal(fightRan, 0)
      const ctx = bot._tickerCtx
      ctx.fightGivenUpId = 1
      bot.health = 4 // hurt lands: stamp arms the divert
      const r = await ticker.tick()
      assert.equal(r.decision.action, 'retreat')
      assert.equal(fightRan, 0, 'diverted tick never reaches fight')
      assert.ok(logs.some((l) => l.includes('taking-fire:')), 'diverted pick logged')
    } finally {
      BEHAVIOURS.fight = origFight
      ticker.destroy()
    }
  })

  it('6-8m band: out of flee range, the unreachable shooter still gets cover (digin)', async () => {
    // Revmux 0ay round 1 (minor): the gate admits to 8m but retreat needs
    // hd<=6 — with no scaffold/home the chain nulls and the log must not
    // fire (it sits strictly after a dispatched pick).
    const bot = fieldBot({ entities: { 1: zombie(1, 6.5, 64, 0) }, health: 20 })
    bot.players = {}
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    const ctx0 = bot._tickerCtx
    ctx0.fightGivenUpId = 1 // latched before tick 1: unreachable from the start
    await ticker.tick()
    const ctx = bot._tickerCtx
    assert.equal(ctx.fightGivenUpId, 1, 'latch holds at 6.5m (candidate within 8)')
    bot.health = 19
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'digin')
    ticker.destroy()
  })

  it('sheltered + hurt + unreachable: no retreat (pacing a 3x3 is not fleeing)', async () => {
    const bot = fireBot(20)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1
    ctx.inShelter = true
    bot.health = 19
    const r = await ticker.tick()
    assert.ok(r.decision.action !== 'retreat' && r.decision.action !== 'pillar', `stood down: ${r.decision.action}`)
    assert.ok(!logs.some((l) => l.includes('taking-fire:')), 'no log while sheltered')
    ticker.destroy()
  })

  it('hurt + reachable + armed at low hp, mob not adjacent: retreats, never re-engages (prod 2026-11-20)', async () => {
    const bot = fireBot(5, [{ name: 'stone_sword', count: 1 }])
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    bot.health = 4
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'retreat')
    ticker.destroy()
  })

  it('hurt + reachable + swordless at low hp: retreats (outmatched, prod bot3 sword=0 death)', async () => {
    const bot = fireBot(5)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    bot.health = 4
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'retreat')
    ticker.destroy()
  })

  it('hurt below 6 hp, zombie cornering at 2.2: swordless retreats, armed fights (prod bot3 mid-pillar death)', async () => {
    for (const [items, want] of [[[], 'retreat'], [[{ name: 'stone_sword', count: 1 }], 'fight']]) {
      const bot = fireBot(5, items)
      bot.entities[1].position = pos(2.2, 64, 0)
      const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
      ticker.work()
      await ticker.tick()
      bot.health = 4
      const r = await ticker.tick()
      assert.equal(r.decision.action, want)
      ticker.destroy()
    }
  })

  it('hurt + reachable + two mobs, armed and healthy: retreats (outmatched crowd)', async () => {
    const bot = fireBot(20, [{ name: 'stone_sword', count: 1 }])
    bot.entities[2] = zombie(2, 5, 64, 1)
    const remote = idleRemote()
    remote.decide = async () => ({ action: 'fight', sprint: false, source: 'laya' })
    const ticker = createTicker({ bot, brain: hybridBrain(remote), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    bot.health = 19
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'retreat')
    ticker.destroy()
  })

  it('cornered: a reachable mob within 3 fights instead of an outmatched retreat (prod bot3 death zombie 1.9)', async () => {
    const bot = fireBot(20, [{ name: 'stone_sword', count: 1 }])
    bot.entities[1] = zombie(1, 2, 64, 0)
    bot.entities[2] = zombie(2, 5, 64, 1)
    const remote = idleRemote()
    remote.decide = async () => ({ action: 'fight', sprint: false, source: 'laya' })
    const ticker = createTicker({ bot, brain: hybridBrain(remote), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    bot.health = 19
    const r = await ticker.tick()
    assert.ok(r.decision.action !== 'retreat' && r.decision.action !== 'pillar', `fought: ${r.decision.action}`)
    ticker.destroy()
  })

  it('continued fire across ticks logs the engage once (latch resets on stale hurt only)', async () => {
    const bot = fireBot(20)
    const ticker = createTicker({ bot, brain: hybridBrain(idleRemote()), tickMs: 10, idleTickMs: 10, autonomous: true })
    ticker.work()
    await ticker.tick()
    const ctx = bot._tickerCtx
    ctx.fightGivenUpId = 1
    bot.health = 19
    const r2 = await ticker.tick()
    assert.equal(r2.decision.action, 'digin')
    bot.health = 18 // still taking fire: the hold re-issues without re-asking
    const r3 = await ticker.tick()
    // The fake body cannot dig: the failed cover falls through to the run at once.
    assert.ok(['digin', 'retreat'].includes(r3.decision.action), r3.decision.action)
    assert.equal(logs.filter((l) => l.includes('taking-fire:')).length, 1, 'one engage log per fire episode')
    // Round 2: quiet ticks let the hurt go stale (latch resets), and the
    // next fire episode logs again — every episode stays visible in prod.
    ctx.lastHurtAt = Date.now() - 60000
    bot.food = 19 // bust the decision cache without re-stamping hurt
    const r4 = await ticker.tick() // hp flat 18: no re-stamp, goal releases the episode
    assert.ok(r4.decision.action !== 'digin', 'stale hurt releases to goal')
    bot.health = 17 // fresh hurt opens episode two
    const r5 = await ticker.tick()
    assert.equal(r5.decision.action, 'digin')
    assert.equal(logs.filter((l) => l.includes('taking-fire:')).length, 2, 'second episode re-logs')
    ticker.destroy()
  })
})
