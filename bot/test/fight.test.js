'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { createTicker, BEHAVIOURS } = require('../src/index')
const { buildState, stateKey, isFightTarget } = require('../src/perception')
const { stubBrain } = require('../src/brain')
const fight = require('../src/behaviours/fight')

// Mock helpers use the same shape as tick.test.js.
function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) }
  }
  return p
}

function mockBot() {
  const calls = { setGoal: 0, stop: 0, attack: 0, lookAt: 0, equip: 0, goals: [] }
  const bot = {
    calls,
    username: 'IdkBot',
    players: {},
    entities: {},
    health: 20,
    food: 20,
    _items: [],
    _moving: false,
    entity: { position: pos(0, 64, 0) },
    inventory: { items: () => bot._items },
    equip (item, dest) { calls.equip++; calls.equipArgs = [item, dest]; if (dest === 'hand') this.heldItem = item },
    lookAt: () => { calls.lookAt++ },
    attack: () => { calls.attack++ },
    pathfinder: {
      setGoal: (goal) => { calls.setGoal++; calls.goals.push(goal) },
      stop: () => { calls.stop++ },
      isMoving: () => bot._moving,
      setMovements: (m) => { calls.movements = m }
    },
    chat: () => {}
  }
  return bot
}

// equipGear batches run on a promise chain (serialised mineflayer window
// clicks): flush macrotasks before asserting equip counts from sync callers.
function flushGear() {
  return new Promise((resolve) => setImmediate(resolve))
}

function playerEntity(x) {
  return { id: 7, position: pos(x, 64, 0) }
}

function mobEntity(id, name, x, opts = {}) {
  const p = pos(x, 64, 0)
  p.offset = (ox, oy, oz) => pos(p.x + ox, p.y + oy, p.z + oz)
  return { id, name, type: 'mob', position: p, height: 1.95, ...opts }
}

// Bridge contract: issuing a goal optimistically sets isMoving, even if
// no position update follows; a later noPath ends that activity. The dry,
// grounded mob is below the wet actor and outside swing reach (qxql.22).
function stationaryBridge() {
  const bot = mockBot()
  bot.entity.position = pos(81.3, 60, -51.7)
  const mob = mobEntity(1, 'zombie', 82.23)
  mob.position.y = 57
  mob.position.z = -50.46
  bot.entities = { 1: mob }
  bot.blockAt = (p) => ({ name: p.y < 57 ? 'stone' : p.y >= 60 ? 'water' : 'air' })
  let pending = 0
  const recordGoal = bot.pathfinder.setGoal
  bot.pathfinder.setGoal = (goal) => {
    recordGoal(goal)
    bot.pathfinder.goal = goal
    bot._moving = !!goal
    pending = goal ? 2 : 0
  }
  return {
    bot, mob,
    pulse(ticker) {
      if (pending > 0 && --pending === 0) {
        bot._moving = false
        if (ticker) ticker.setPathStatus('noPath')
      }
    },
    goals: () => bot.calls.goals.filter((g) => g && g.entity === mob).length
  }
}

describe('observed pursuit progress (qxql.22)', () => {
  it('bounds stationary optimistic goal/noPath activity and retires the live work-mode goal', () => {
    const { bot, mob, pulse, goals } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let t = 0; t < 240; t++) {
      fight(bot, ctx, null, { hostile: mob })
      pulse()
    }
    assert.equal(ctx.fightGivenUpId, mob.id)
    assert.equal(ctx.fightPursuit, 19)
    assert.equal(goals(), 4, 'initial goal plus three spaced retries, then quiet')
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(bot._moving, false)
    assert.equal(bot.calls.attack, 0)
  })

  it('same-position recovery releases cannot renew the active pursuit budget', () => {
    const recover = require('../src/behaviours/recover')
    const { bot, mob, pulse, goals } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let t = 0; t < 20; t++) {
      if (t > 0 && t % 5 === 0) {
        recover.setStuck(ctx, 'fight', mob.position, 'fight:1')
        ctx.recovery = { action: 'dig_step', status: 'done' }
        recover.release(bot, ctx, 'done')
        assert.equal(ctx.lastGoalKey, '')
        assert.equal(ctx.recovery, null)
      }
      fight(bot, ctx, null, { hostile: mob })
      pulse()
    }
    assert.equal(ctx.fightGivenUpId, mob.id)
    assert.equal(ctx.fightPursuit, 19)
    assert.ok(goals() <= 7, `re-entry caused ${goals()} pursuit goals`)
  })

  it('observed approach and sideways detours replenish the budget even when noPath says stopped', () => {
    for (const [axis, moving] of [['x', false], ['z', false], ['x', true], ['z', true]]) {
      const bot = mockBot()
      bot._moving = moving
      const mob = mobEntity(1, 'zombie', 8)
      const ctx = { lastGoalKey: '' }
      fight(bot, ctx, null, { hostile: mob })
      for (let leg = 0; leg < 4; leg++) {
        for (let t = 0; t < 16; t++) fight(bot, ctx, null, { hostile: mob })
        bot.entity.position[axis] += 0.6 // mutate the live Vec3, as snapshots may do
        fight(bot, ctx, null, { hostile: mob })
        assert.equal(ctx.fightPursuit, 0, axis)
        assert.equal(ctx.fightGivenUpId, null, axis)
      }
      for (let t = 0; t < 19; t++) fight(bot, ctx, null, { hostile: mob })
      assert.equal(ctx.fightGivenUpId, mob.id, 'a later stall still has a bound')
    }
  })

  it('re-entry preserves retry spacing without resetting the pursuit budget', () => {
    const { bot, mob, pulse, goals } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let t = 0; t < 5; t++) { fight(bot, ctx, null, { hostile: mob }); pulse() }
    require('../src/behaviours/util').clearGoal(bot, ctx)
    fight(bot, ctx, null, { hostile: mob }) // re-enter at spent tick 5
    pulse()
    assert.equal(goals(), 2)
    for (let t = 0; t < 5; t++) { fight(bot, ctx, null, { hostile: mob }); pulse() }
    assert.equal(goals(), 2, 'a fresh search gets the entire retry allowance')
    fight(bot, ctx, null, { hostile: mob })
    assert.equal(goals(), 3)
    assert.equal(ctx.fightPursuit, 11)
  })

  it('small position jitter and target motion do not masquerade as body progress', () => {
    const { bot, mob, pulse } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let t = 0; t < 20; t++) {
      bot.entity.position.x = 81.3 + (t % 2) * 0.1
      mob.position.x = 82.23 + (t % 2) * 0.2
      fight(bot, ctx, null, { hostile: mob })
      pulse()
    }
    assert.equal(ctx.fightGivenUpId, mob.id)
  })

  it('airborne bobbing cannot renew pursuit, while a grounded floor change can', () => {
    const { bot, mob, pulse } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let t = 0; t < 20; t++) {
      bot.entity.position.y = t % 2 ? 61.2 : 60
      bot.entity.onGround = t % 2 === 0
      fight(bot, ctx, null, { hostile: mob })
      pulse()
    }
    assert.equal(ctx.fightGivenUpId, mob.id)

    const climb = stationaryBridge()
    const climbCtx = { lastGoalKey: '' }
    for (let t = 0; t < 18; t++) fight(climb.bot, climbCtx, null, { hostile: climb.mob })
    climb.bot.entity.position.y = 61
    climb.bot.entity.onGround = true
    fight(climb.bot, climbCtx, null, { hostile: climb.mob })
    assert.equal(climbCtx.fightPursuit, 0)
    assert.equal(climbCtx.fightGivenUpId, null)
  })

  it('a new target and a disappeared target start fresh pursuit histories', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const a = mobEntity(1, 'zombie', 6)
    for (let t = 0; t < 18; t++) fight(bot, ctx, null, { hostile: a })
    const b = mobEntity(2, 'zombie', 6)
    fight(bot, ctx, null, { hostile: b })
    assert.equal(ctx.fightPursuit, 0)
    for (let t = 0; t < 17; t++) fight(bot, ctx, null, { hostile: b })
    fight(bot, ctx, null, { hostile: null })
    fight(bot, ctx, null, { hostile: b })
    assert.equal(ctx.fightPursuit, 0)
    assert.equal(ctx.fightGivenUpId, null)
  })

  it('the real ticker yields after optimistic activity, waits 30 ticks, then grants a bounded reprobe', async () => {
    const { bot, mob, pulse, goals } = stationaryBridge()
    mob.position.x = 85.23 // keep the mob >6 blocks from the resting player
    // Just outside the brain's follow radius but within GoalFollow's
    // floored radius: the cooldown can rest, rather than start a separate
    // stationary player-follow recovery while we measure the reprobe.
    const player = playerEntity(78.1)
    player.position.y = 60
    player.position.z = -51.7
    bot.players = { Steve: { username: 'Steve', entity: player } }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    const tick = async () => {
      const result = await ticker.tick()
      pulse(ticker)
      return result
    }
    try {
      for (let t = 0; t < 20; t++) assert.equal((await tick()).decision.action, 'fight')
      assert.equal(bot._tickerCtx.fightGivenUpId, mob.id)
      assert.equal(goals(), 4)
      for (let t = 0; t < 29; t++) assert.equal((await tick()).decision.action, 'follow')
      assert.equal(goals(), 4)
      assert.equal((await tick()).decision.action, 'fight')
      assert.equal(bot._tickerCtx.fightPursuit, 0, 'reprobe receives the existing full budget')
      for (let t = 0; t < 19; t++) await tick()
      assert.equal(bot._tickerCtx.fightGivenUpId, mob.id)
      assert.equal(goals(), 8)
    } finally {
      ticker.destroy()
    }
  })

  it('ticker recovery ownership pauses pursuit accounting and same-position release resumes it', async () => {
    const recover = require('../src/behaviours/recover')
    const { bot, mob, pulse, goals } = stationaryBridge()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(100) } }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    const tick = async () => { const r = await ticker.tick(); pulse(ticker); return r }
    try {
      for (let t = 0; t < 10; t++) await tick()
      const ctx = bot._tickerCtx
      const spent = ctx.fightPursuit
      const issued = goals()
      recover.setStuck(ctx, 'fight', mob.position, 'fight:1')
      ctx.recovery = { action: 'wait', status: 'running', source: 'fsm' }
      for (let t = 0; t < 3; t++) {
        assert.equal((await tick()).decision.action, 'wait')
        assert.equal(ctx.body.owner, 'recover')
        assert.equal(ctx.fightPursuit, spent)
        assert.equal(goals(), issued)
      }
      // Model the existing completion contract; this asserts no physical
      // escape. The real release clears the goal but not pursuit history.
      ctx.recovery.action = 'dig_step'
      recover.release(bot, ctx, 'done')
      for (let t = 0; t < 10; t++) assert.equal((await tick()).decision.action, 'fight')
      assert.equal(ctx.fightGivenUpId, mob.id)
      assert.equal(ctx.fightPursuit, 19)
      assert.ok(goals() <= 5)
    } finally {
      ticker.destroy()
    }
  })

  it('emits terminal attribution once while the pursuit remains latched', (t) => {
    const lines = []
    t.mock.method(console, 'log', (line) => lines.push(line))
    const { bot, mob, pulse } = stationaryBridge()
    const ctx = { lastGoalKey: '' }
    for (let n = 0; n < 240; n++) {
      fight(bot, ctx, null, { hostile: mob })
      pulse()
    }
    assert.equal(lines.length, 1)
    assert.match(lines[0], /fight pursuit=give-up branch=stationary target=1:zombie .*ticks=19 anchor=81\.30,60\.00,-51\.70 pos=81\.30,60\.00,-51\.70$/)
  })
})

describe('perception hostile facts', () => {
  it('finds the nearest zombie: distance, entity, near-player flag', () => {
    const bot = mockBot()
    const zombie = mobEntity(1, 'zombie', 2)
    bot.entities = { 1: zombie }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, 2)
    assert.equal(state.hostile, zombie)
    assert.equal(state.hostile_near_player, false) // zombie->player is 8 blocks
  })

  it('counts zombie_villager/guardian/etc as hostile; a villager is not (vmzq.56)', () => {
    for (const name of ['zombie_villager', 'guardian', 'elder_guardian', 'wither_skeleton', 'magma_cube']) {
      const bot = mockBot()
      const mob = mobEntity(1, name, 3)
      bot.entities = { 1: mob }
      const state = buildState(bot, playerEntity(10), null)
      assert.equal(state.nearby_hostiles, 1, name)
      // 5iap: guardians are counted but not melee-chase targets
      assert.equal(state.hostile, name.endsWith('guardian') ? null : mob, name)
    }
    const bot = mockBot()
    bot.entities = { 1: mobEntity(1, 'villager', 3) }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.nearby_hostiles, 0)
    assert.equal(state.hostile, null)
  })

  it('marks hostile_near_player when the mob is close to the player', () => {
    const bot = mockBot()
    bot.entities = { 1: mobEntity(1, 'zombie', 8) }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, 8)
    assert.equal(state.hostile_near_player, true) // zombie->player is 2 blocks
  })

  it('ignores creepers for fight but still counts them as nearby', () => {
    const bot = mockBot()
    bot.entities = { 9: mobEntity(9, 'creeper', 2) }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, null)
    assert.equal(state.hostile, null)
    assert.equal(state.hostile_near_player, false)
    assert.equal(state.nearby_hostiles, 1) // compatibility count kept
  })

  it('ignores endermen: no hostile, no swing; zombie beside one still targeted (3lfs)', () => {
    const bot = mockBot()
    bot.entities = { 8: mobEntity(8, 'enderman', 3) }
    assert.equal(isFightTarget(bot.entities[8], pos(0, 64, 0), null), false)
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile, null)
    assert.equal(require('../src/reflexes').meleeReflex(bot, {}, state), false)
    assert.equal(bot.calls.attack, 0)
    const zombie = mobEntity(1, 'zombie', 5)
    bot.entities[1] = zombie
    assert.equal(buildState(bot, playerEntity(10), null).hostile, zombie)
  })

  it('never ranks players or passive mobs as hostiles', () => {
    const bot = mockBot()
    const zombie = mobEntity(1, 'zombie', 5)
    bot.entities = {
      // 'zombie' is a legal player name: the type guard, not the allowlist,
      // is what keeps the escort target out of the fight scan.
      7: { id: 7, type: 'player', name: 'zombie', position: pos(2, 64, 0) },
      3: { id: 3, type: 'mob', name: 'pig', position: pos(3, 64, 0), height: 1.0 },
      1: zombie
    }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, 5)
    assert.equal(state.hostile, zombie)
    assert.equal(state.nearby_hostiles, 1) // real zombie only
  })

  it('isFightTarget classifies kinds, not ranges alone', () => {
    const botPos = pos(0, 64, 0)
    const zombie = mobEntity(1, 'zombie', 2)
    assert.equal(isFightTarget(zombie, botPos, null), true)
    assert.equal(isFightTarget(mobEntity(9, 'creeper', 2), botPos, null), false)
    assert.equal(isFightTarget(mobEntity(10, 'guardian', 2), botPos, null), false)
    assert.equal(isFightTarget(mobEntity(11, 'elder_guardian', 2), botPos, null), false)
    assert.equal(isFightTarget({ id: 7, type: 'player', name: 'Steve', position: pos(2, 64, 0) }, botPos, null), false)
    assert.equal(isFightTarget({ id: 7, type: 'player', name: 'zombie', position: pos(2, 64, 0) }, botPos, null), false)
    assert.equal(isFightTarget({ id: 3, type: 'mob', name: 'pig', position: pos(2, 64, 0) }, botPos, null), false)
    assert.equal(isFightTarget(null, botPos, null), false)
    assert.equal(isFightTarget(mobEntity(2, 'skeleton', 20), botPos, null), false)
  })

  it('prefers the nearest non-creeper when a creeper is closer', () => {
    const bot = mockBot()
    const zombie = mobEntity(1, 'zombie', 5)
    bot.entities = { 9: mobEntity(9, 'creeper', 2), 1: zombie }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, 5)
    assert.equal(state.hostile, zombie)
  })

  it('finds a hostile far from the bot but near the player', () => {
    const bot = mockBot()
    bot.entities = { 1: mobEntity(1, 'zombie', 12) }
    const state = buildState(bot, playerEntity(10), null)
    assert.equal(state.hostile_distance, 12)
    assert.equal(state.hostile_near_player, true) // zombie->player is 2 blocks
  })

  it('treats exactly 8 blocks as in range for the bot arm', () => {
    const bot = mockBot()
    bot.entities = { 1: mobEntity(1, 'zombie', 8) }
    const state = buildState(bot, playerEntity(30), null)
    assert.equal(state.hostile_distance, 8)
    assert.equal(state.hostile_near_player, false)
  })

  it('yields null hostile when nothing is in range', () => {
    const bot = mockBot()
    bot.entities = { 2: mobEntity(2, 'skeleton', 20) }
    const state = buildState(bot, playerEntity(30), null)
    assert.equal(state.hostile_distance, null)
    assert.equal(state.hostile, null)
    assert.equal(state.hostile_near_player, false)
  })

  it('flags the current hostile unreachable when fight gave up on it', () => {
    const bot = mockBot()
    const zombie = mobEntity(1, 'zombie', 2)
    bot.entities = { 1: zombie }
    assert.equal(buildState(bot, playerEntity(10), null, null).hostile_reachable, true)
    assert.equal(buildState(bot, playerEntity(10), null, undefined).hostile_reachable, true)
    const unreach = buildState(bot, playerEntity(10), null, 1)
    assert.equal(unreach.hostile, zombie)
    assert.equal(unreach.hostile_reachable, false)
    assert.equal(buildState(bot, playerEntity(10), null, 2).hostile_reachable, true) // latch names another mob
  })

  it('stateKey changes when reachability flips', () => {
    const base = { distance_to_player: 10, player_visible: true, player_moving: false, bot_health: 20, bot_food: 20, nearby_hostiles: 1, hostile_distance: 6, hostile_near_player: false, hostile_reachable: true }
    assert.notEqual(stateKey(base), stateKey({ ...base, hostile_reachable: false }))
  })

  it('stateKey changes when a hostile approaches', () => {
    const base = { distance_to_player: 10, player_visible: true, player_moving: false, bot_health: 20, bot_food: 20, nearby_hostiles: 1, hostile_distance: null, hostile_near_player: false }
    assert.notEqual(stateKey(base), stateKey({ ...base, hostile_distance: 4 }))
    assert.notEqual(stateKey({ ...base, hostile_distance: 7.4 }), stateKey({ ...base, hostile_distance: 4.2 }))
    assert.notEqual(stateKey({ ...base, hostile_distance: 4 }), stateKey({ ...base, hostile_distance: 4, hostile_near_player: true }))
  })
})

describe('fight behaviour', () => {
  it('swings once per call and sets the goal once at 2 blocks', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const state = { hostile: mobEntity(1, 'zombie', 2) }
    fight(bot, ctx, playerEntity(10), state)
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.attack, 1)
    assert.equal(bot.calls.lookAt, 1)
    bot._moving = true
    fight(bot, ctx, playerEntity(10), state)
    assert.equal(bot.calls.setGoal, 1) // same target, already moving: no re-issue
    assert.equal(bot.calls.attack, 2) // one swing per tick
  })

  it('walks but does not swing at 6 blocks', () => {
    const bot = mockBot()
    fight(bot, { lastGoalKey: '' }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 6) })
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.attack, 0)
    assert.equal(bot.calls.lookAt, 0)
  })

  it('swing gate: attacks at exactly 3 blocks, not at 3.1', () => {
    const near = mockBot()
    fight(near, { lastGoalKey: '' }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 3) })
    assert.equal(near.calls.attack, 1)
    const far = mockBot()
    fight(far, { lastGoalKey: '' }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 3.1) })
    assert.equal(far.calls.attack, 0)
    assert.equal(far.calls.setGoal, 1)
  })

  it('equips the first sword once per target', async () => {
    const bot = mockBot()
    const sword = { name: 'iron_sword' }
    bot._items = [{ name: 'dirt' }, sword]
    const ctx = { lastGoalKey: '' }
    const first = { hostile: mobEntity(1, 'zombie', 2) }
    fight(bot, ctx, playerEntity(10), first)
    await flushGear()
    assert.equal(bot.calls.equip, 1)
    assert.deepEqual(bot.calls.equipArgs, [sword, 'hand'])
    // stationary at melee range: the steady state while swinging — still one equip
    fight(bot, ctx, playerEntity(10), first)
    fight(bot, ctx, playerEntity(10), first)
    await flushGear()
    assert.equal(bot.calls.equip, 1) // same target: no re-equip
    assert.equal(bot.calls.attack, 3)
    assert.equal(bot.calls.setGoal, 1) // goal satisfied: no re-issue
    bot._moving = false
    fight(bot, ctx, playerEntity(10), { hostile: mobEntity(2, 'zombie', 2) })
    await flushGear()
    assert.equal(bot.calls.equip, 2) // new target: equip again
  })

  it('never equips without a sword in inventory', async () => {
    const bot = mockBot()
    bot._items = [{ name: 'dirt' }]
    fight(bot, { lastGoalKey: '' }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 2) })
    await flushGear()
    assert.equal(bot.calls.equip, 0)
    assert.equal(bot.calls.attack, 1) // fists are fine
  })

  it('gives up pursuit and shadows the player instead of freezing', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const zombie = mobEntity(1, 'zombie', 6)
    const state = { hostile: zombie }
    for (let t = 0; t < 7; t++) fight(bot, ctx, player, state)
    assert.equal(bot.calls.setGoal, 2) // initial + one spaced retry, not 7
    for (let t = 0; t < 18; t++) fight(bot, ctx, player, state)
    const mobGoals = bot.calls.goals.filter((g) => g.entity === zombie)
    assert.equal(mobGoals.length, 4) // initial + retries, then quiet
    assert.equal(bot.calls.stop, 0) // never stop an empty path
    assert.equal(bot.calls.attack, 0)
    const last = bot.calls.goals[bot.calls.goals.length - 1]
    assert.equal(last.entity, player) // shadowing the player, not frozen
  })

  it('swings if a given-up mob walks into range', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const near = { hostile: mobEntity(1, 'zombie', 6) }
    fight(bot, ctx, player, near)
    for (let t = 0; t < 20; t++) fight(bot, ctx, player, near)
    const mobGoals = () => bot.calls.goals.filter((g) => g.entity && g.entity.name === 'zombie')
    assert.equal(mobGoals().length, 4) // given up: mob goal retired
    assert.equal(bot.calls.stop, 0)
    fight(bot, ctx, player, { hostile: mobEntity(1, 'zombie', 2) })
    assert.equal(bot.calls.attack, 1) // re-engaged without a new pursuit
    assert.equal(mobGoals().length, 4) // the swing issued no new goal
  })

  it('holds the incumbent when the newcomer is only just nearer', () => {
    const bot = mockBot()
    const a = mobEntity(1, 'zombie', 5.0)
    bot.entities = { 1: a, 2: mobEntity(2, 'zombie', 5.2) }
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    fight(bot, ctx, player, { hostile: a })
    assert.equal(bot.calls.setGoal, 1)
    const b = mobEntity(2, 'zombie', 4.9) // genuinely nearest now, by 0.1
    bot.entities = { 1: a, 2: b }
    fight(bot, ctx, player, { hostile: b })
    assert.equal(bot.calls.setGoal, 1) // margin (2) not beaten: no switch
  })

  it('stays on target when the nearest rank flip-flops', async () => {
    const bot = mockBot()
    bot._items = [{ name: 'iron_sword' }]
    const a = mobEntity(1, 'zombie', 5)
    const b = mobEntity(2, 'zombie', 6)
    bot.entities = { 1: a, 2: b }
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    fight(bot, ctx, player, { hostile: a })
    await flushGear()
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.equip, 1)
    fight(bot, ctx, player, { hostile: b }) // perception re-ranked
    assert.equal(bot.calls.setGoal, 1) // no crossover churn
    assert.equal(bot.calls.equip, 1)
    delete bot.entities[1] // A despawns: switch to B
    fight(bot, ctx, player, { hostile: b })
    await flushGear()
    assert.equal(bot.calls.setGoal, 2)
    assert.equal(bot.calls.equip, 2)
  })

  it('engages a new mob instead of resurrecting a given-up one', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const a = mobEntity(1, 'zombie', 6)
    bot.entities = { 1: a }
    fight(bot, ctx, player, { hostile: a })
    for (let t = 0; t < 20; t++) fight(bot, ctx, player, { hostile: a })
    const b = mobEntity(2, 'zombie', 4) // reachable, now nearest
    bot.entities = { 1: a, 2: b }
    fight(bot, ctx, player, { hostile: b })
    const last = bot.calls.goals[bot.calls.goals.length - 1]
    assert.equal(last.entity, b) // pursuing B, not shadowing past A
  })

  it('swings at a new mob in range while the incumbent is given up', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const a = mobEntity(1, 'zombie', 6)
    bot.entities = { 1: a }
    fight(bot, ctx, player, { hostile: a })
    for (let t = 0; t < 20; t++) fight(bot, ctx, player, { hostile: a })
    const b = mobEntity(2, 'zombie', 2)
    bot.entities = { 1: a, 2: b }
    fight(bot, ctx, player, { hostile: b })
    assert.equal(bot.calls.attack, 1)
  })

  it('switches to a newcomer nearer by the margin', () => {
    const bot = mockBot()
    const a = mobEntity(1, 'zombie', 7)
    const b = mobEntity(2, 'zombie', 2)
    bot.entities = { 1: a, 2: b }
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    fight(bot, ctx, player, { hostile: a })
    assert.equal(bot.calls.setGoal, 1)
    fight(bot, ctx, player, { hostile: b }) // 5 nearer: margin (2) beaten
    assert.equal(bot.calls.setGoal, 2)
    const last = bot.calls.goals[bot.calls.goals.length - 1]
    assert.equal(last.entity, b)
  })

  it('never re-probes on its own after give-up: shadows until the brain looks away', () => {
    // Re-probe lives in the ticker now (it clears the give-up latch after 30
    // ticks): fight called directly must NOT start a new pursuit by itself.
    const bot = mockBot()
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const zombie = mobEntity(1, 'zombie', 6)
    const state = { hostile: zombie }
    for (let t = 0; t < 21; t++) fight(bot, ctx, player, state)
    const mobGoals = () => bot.calls.goals.filter((g) => g.entity === zombie)
    assert.equal(mobGoals().length, 4) // given up
    for (let t = 0; t < 40; t++) fight(bot, ctx, player, state)
    assert.equal(mobGoals().length, 4) // still shadowing, no fresh pursuit
    const last = bot.calls.goals[bot.calls.goals.length - 1]
    assert.equal(last.entity, player)
    assert.equal(bot.calls.stop, 0)
    assert.equal(bot.calls.attack, 0)
  })

  it('delegates to follow when fight has no hostile: no stop, one follow goal', () => {
    // Regression: stop() latches stopPathing and the next setGoal nulls the
    // goal in the same tick, so the no-hostile fallback must never stop —
    // it delegates to follow.js (one follow implementation).
    const player = { id: 7, username: 'Steve', position: pos(10, 64, 0) }
    const missing = mockBot()
    const ctx = { lastGoalKey: 'fight:1' }
    fight(missing, ctx, player, { hostile: null })
    assert.equal(missing.calls.stop, 0) // stationary: nothing to halt
    assert.equal(missing.calls.attack, 0)
    assert.equal(missing.calls.setGoal, 1)
    assert.equal(ctx.lastGoalKey, 'follow:Steve')
    const last = missing.calls.goals[missing.calls.goals.length - 1]
    assert.equal(last.entity, player) // bodyguard via follow, not parked
    const dead = mockBot()
    dead._moving = true
    const deadCtx = { lastGoalKey: 'fight:1' }
    fight(dead, deadCtx, player, { hostile: mobEntity(1, 'zombie', 2, { isValid: false }) })
    assert.equal(dead.calls.stop, 0) // moving: still no stop, goal must stick
    assert.equal(dead.calls.attack, 0)
    assert.equal(dead.calls.setGoal, 1)
    assert.equal(deadCtx.lastGoalKey, 'follow:Steve')
    assert.equal(dead.calls.goals[dead.calls.goals.length - 1].entity, player)
    fight(dead, deadCtx, player, { hostile: null })
    assert.equal(dead.calls.stop, 0)
    assert.equal(dead.calls.setGoal, 1) // moving: follow spaces re-issues
  })
})

// idkcraft-2pkm: a flying mob is never pursued (no tower / scaffold path).
describe('airborne target (phantom) builds no column', () => {
  // ground at y<=63, open air above; only the column under x=6 is probed.
  const world = (bot, groundTop = 63) => {
    bot.blockAt = (p) => ({ name: p.y <= groundTop ? 'stone' : 'air' })
    return bot
  }
  const phantom = (x, y, name = 'phantom') => {
    const m = mobEntity(9, name, x)
    m.position.y = y
    return m
  }

  it('phantom at y+6 over air: no mob goal, written off, shadows the player', () => {
    const bot = world(mockBot())
    const ctx = { lastGoalKey: '' }
    const player = playerEntity(10)
    const ph = phantom(2, 70)
    for (let t = 0; t < 5; t++) fight(bot, ctx, player, { hostile: ph })
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === ph).length, 0)
    assert.equal(ctx.fightGivenUpId, 9) // brain sees hostile_reachable=false
    assert.equal(bot.calls.goals[bot.calls.goals.length - 1].entity, player)
    assert.equal(bot.calls.attack, 0)
  })

  it('work mode (no player): drops a running pursuit goal at a mob that took off', () => {
    const bot = world(mockBot())
    const ph = phantom(2, 64, 'blaze')
    const ctx = { lastGoalKey: '' }
    fight(bot, ctx, null, { hostile: ph }) // grounded blaze at y=64: pursued (ground mobs unchanged)
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === ph).length, 1)
    bot.pathfinder.goal = bot.calls.goals[0]
    ph.position.y = 70 // lifts off
    fight(bot, ctx, null, { hostile: ph })
    assert.equal(bot.calls.goals[bot.calls.goals.length - 1], null) // pursuit cleared
    assert.equal(ctx.lastGoalKey, '')
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === ph).length, 1) // no new one
  })

  it('a spider clinging above reach spends the stationary budget without a pillar', () => {
    const bot = world(mockBot())
    const ctx = { lastGoalKey: '', work: true }
    const spider = phantom(2, 70, 'spider')
    for (let i = 0; i < 20; i++) fight(bot, ctx, null, { hostile: spider })
    assert.equal(ctx.fightGivenUpId, spider.id)
    assert.equal(bot.calls.goals.filter(Boolean).length, 0)
  })

  it('a falling walker gets no goal and no latch; pursued again once it lands', () => {
    const bot = world(mockBot())
    const ctx = { lastGoalKey: '' }
    const z = phantom(6, 70, 'zombie')
    fight(bot, ctx, null, { hostile: z })
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === z).length, 0)
    assert.equal(ctx.fightGivenUpId, undefined) // not written off for 30 ticks
    z.position.y = 64 // landed
    fight(bot, ctx, null, { hostile: z })
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === z).length, 1)
  })

  it('a mob on a slab over air is grounded (own cell probed)', () => {
    const bot = mockBot()
    bot.blockAt = (p) => ({ name: p.y === 64 ? 'stone_slab' : 'air' })
    assert.equal(fight.airborne(bot, phantom(0, 64.5, 'zombie')), false)
  })

  it('swooping into melee range still gets swung, never a pursuit goal', () => {
    const bot = world(mockBot())
    const ctx = { lastGoalKey: '' }
    const ph = phantom(1, 64) // low over ground: still a flyer by kind
    fight(bot, ctx, playerEntity(10), { hostile: ph })
    fight(bot, ctx, playerEntity(10), { hostile: ph })
    assert.equal(bot.calls.attack, 2)
    assert.equal(bot.calls.goals.filter((g) => g && g.entity === ph).length, 0)
    assert.equal(ctx.fightGivenUpId, undefined) // in reach: not written off
    ctx.reflexSwung = true
    fight(bot, ctx, playerEntity(10), { hostile: ph })
    assert.equal(bot.calls.attack, 2) // one swing per tick
  })

  it('airborne(): ground/water within two cells is grounded; no blockAt reads grounded', () => {
    const bot = world(mockBot())
    const z = (y) => phantom(0, y, 'zombie')
    assert.equal(fight.airborne(bot, z(64)), false)
    assert.equal(fight.airborne(bot, z(65.4)), false)
    assert.equal(fight.airborne(bot, z(66)), true)
    assert.equal(fight.airborne(bot, phantom(0, 64)), true) // flyer by kind
    bot.blockAt = () => ({ name: 'water' })
    assert.equal(fight.airborne(bot, z(70)), false)
    bot.blockAt = () => ({ name: 'cave_air' })
    assert.equal(fight.airborne(bot, z(70)), true)
    bot.blockAt = () => null
    assert.equal(fight.airborne(bot, z(70)), false)
    assert.equal(fight.airborne(mockBot(), z(70)), false)
  })
})

// idkcraft-neuc.64: a mob in water is swing-only, never pursued (v2 drowned
// at the spawn lake: the pursuit goal is the mob, no water cost can steer it).
describe('hostile in water is never pursued', () => {
  // water at y=64..65 under x>=5 (lake), sand everywhere else.
  const lake = (bot, headWater = true) => {
    bot.blockAt = (p) => {
      if (p.x >= 5 && p.y === 64) return { name: 'water' }
      if (p.x >= 5 && p.y === 65 && headWater) return { name: 'water' }
      return { name: p.y < 64 ? 'sand' : 'air' }
    }
    return bot
  }
  const mobGoals = (bot, m) => bot.calls.goals.filter((g) => g && g.entity === m).length

  it('drowned 6 blocks out in water: no pursuit, written off, brain sees unreachable', () => {
    const bot = lake(mockBot())
    const ctx = { lastGoalKey: '' }
    const d = mobEntity(9, 'drowned', 6)
    bot.entities = { 9: d }
    for (let t = 0; t < 5; t++) fight(bot, ctx, null, { hostile: d })
    assert.equal(mobGoals(bot, d), 0)
    assert.equal(ctx.fightGivenUpId, 9)
    assert.equal(buildState(bot, playerEntity(20), null, ctx.fightGivenUpId).hostile_reachable, false)
    assert.equal(bot.calls.attack, 0)
  })

  it('drowned in reach (2.5 blocks) in water: swung, still no goal', () => {
    const bot = mockBot()
    bot.blockAt = (p) => ({ name: p.y === 64 ? 'water' : 'air' })
    const ctx = { lastGoalKey: '' }
    const d = mobEntity(9, 'drowned', 2.5)
    fight(bot, ctx, null, { hostile: d })
    assert.equal(bot.calls.attack, 1)
    assert.equal(mobGoals(bot, d), 0)
  })

  it('the same drowned on sand is pursued as before', () => {
    const bot = lake(mockBot())
    const ctx = { lastGoalKey: '' }
    const d = mobEntity(9, 'drowned', 3.5)
    fight(bot, ctx, null, { hostile: d })
    assert.equal(mobGoals(bot, d), 1)
    assert.equal(ctx.fightGivenUpId, null)
  })

  it('a zombie wading at the shore (feet water, head air) counts as in water', () => {
    const bot = lake(mockBot(), false)
    assert.equal(fight.inWater(bot, mobEntity(9, 'zombie', 6)), true)
    const ctx = { lastGoalKey: '' }
    const z = mobEntity(9, 'zombie', 6)
    fight(bot, ctx, null, { hostile: z })
    assert.equal(mobGoals(bot, z), 0)
    assert.equal(ctx.fightGivenUpId, 9)
  })

  it('drops a live pursuit once its mob steps into the water', () => {
    const bot = lake(mockBot())
    const ctx = { lastGoalKey: '' }
    const d = mobEntity(9, 'drowned', 4)
    fight(bot, ctx, null, { hostile: d })
    assert.equal(mobGoals(bot, d), 1)
    bot.pathfinder.goal = bot.calls.goals[0]
    d.position.x = 6
    fight(bot, ctx, null, { hostile: d })
    assert.equal(bot.calls.goals[bot.calls.goals.length - 1], null)
    assert.equal(mobGoals(bot, d), 1)
  })

  it('inWater(): kelp/seagrass count; unknown or missing cells read dry', () => {
    const bot = mockBot()
    const d = mobEntity(9, 'drowned', 0)
    assert.equal(fight.inWater(bot, d), false) // no blockAt
    bot.blockAt = () => null
    assert.equal(fight.inWater(bot, d), false)
    bot.blockAt = () => { throw new Error('unloaded') }
    assert.equal(fight.inWater(bot, d), false)
    bot.blockAt = (p) => ({ name: p.y === 65 ? 'seagrass' : 'air' })
    assert.equal(fight.inWater(bot, d), true)
  })
})

describe('stub fight end-to-end', () => {
  it('zombie at 4 blocks -> fight; zombie gone -> follow', async () => {
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(10) } }
    bot.entities = { 1: mobEntity(1, 'zombie', 4) }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    const r1 = await ticker.tick()
    assert.equal(r1.decision.action, 'fight')
    assert.equal(r1.decision.source, 'stub')
    assert.equal(bot.calls.setGoal, 1)
    assert.equal(bot.calls.attack, 0) // 4 blocks: walking in, out of swing range
    delete bot.entities[1] // zombie dies
    const r2 = await ticker.tick()
    assert.equal(r2.decision.action, 'follow')
    assert.equal(r2.calledBrain, true) // hostile facts changed the state key
  })

  it('fight is wired in the dispatch table', () => {
    assert.equal(BEHAVIOURS.fight, fight)
  })

  it('unreachable zombie -> brain yields follow, ticker re-probes -> fight', async () => {
    // Zombie at 6 blocks of the bot but far from the player: reachable means
    // fight, the give-up latch means follow, the 30-tick re-probe means fight.
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(30) } }
    bot.entities = { 1: mobEntity(1, 'zombie', 6) }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    const actions = []
    let r = await ticker.tick()
    actions.push(r.decision.action)
    assert.equal(actions[0], 'fight')
    for (let t = 0; t < 25; t++) actions.push((await ticker.tick()).decision.action)
    const firstFollow = actions.indexOf('follow')
    assert.ok(firstFollow > 0, `brain never yielded follow: ${actions.join(',')}`)
    assert.ok(actions.slice(0, firstFollow).every((a) => a === 'fight'))
    assert.ok(actions.slice(firstFollow).every((a) => a === 'follow'))
    for (let t = 0; t < 35; t++) actions.push((await ticker.tick()).decision.action)
    assert.ok(actions.slice(firstFollow + 30).includes('fight'), `ticker never re-probed: ${actions.slice(firstFollow).join(',')}`)
  })

  it('given-up incumbent with a nearer reachable mob -> fights the newcomer', async () => {
    // A at 6 blocks stalls pursuit; B appears at 5 (inside the 2-block sticky
    // margin, so fight holds A while perception ranks B nearest). After A is
    // written off the brain must send the body to reachable B — never re-arm
    // A forever, never strand on follow while B threatens.
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(30) } }
    const a = mobEntity(1, 'zombie', 6)
    bot.entities = { 1: a }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    for (let t = 0; t < 10; t++) await ticker.tick() // pursuing A
    const b = mobEntity(2, 'zombie', 5)
    bot.entities = { 1: a, 2: b }
    const actions = []
    for (let t = 0; t < 50; t++) actions.push((await ticker.tick()).decision.action)
    const goalsFor = (m) => bot.calls.goals.filter((g) => g.entity === m).length
    assert.ok(goalsFor(b) >= 1, 'newcomer B never pathed to')
    assert.ok(actions.includes('follow'), `brain never saw unreachable: ${actions.join(',')}`)
    assert.equal(bot.calls.attack, 0) // both out of swing range throughout
  })

  it('latched mob that walks into melee range gets swung on the next tick', async () => {
    // Pursuit stalls and the brain yields follow; the zombie then walks to 1
    // block with the player still far, so only the melee override can bring
    // fight back — the bot must swing instead of taking hits until re-probe.
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(30) } }
    bot.entities = { 1: mobEntity(1, 'zombie', 6) }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    for (let t = 0; t < 25; t++) await ticker.tick()
    bot.entities = { 1: mobEntity(1, 'zombie', 1) }
    const before = bot.calls.attack
    const r = await ticker.tick()
    assert.equal(r.decision.action, 'fight')
    assert.ok(bot.calls.attack > before, 'no swing at a melee mob')
  })

  it('latched mob that despawns clears the latch instead of throwing', async () => {
    // Latch set on a stalled zombie; the mob then dies. The stale-latch
    // guard must clear it (and never dereference the gone entity): the next
    // tick still dispatches follow instead of dying in the tick catch.
    const bot = mockBot()
    bot.players = { Steve: { username: 'Steve', entity: playerEntity(30) } }
    bot.entities = { 1: mobEntity(1, 'zombie', 6) }
    const ticker = createTicker({ bot, brain: stubBrain, tickMs: 10, idleTickMs: 10 })
    for (let t = 0; t < 25; t++) await ticker.tick()
    delete bot.entities[1] // zombie dies after give-up
    const r = await ticker.tick()
    assert.ok(r.decision, 'tick threw on the gone entity')
    assert.equal(r.decision.action, 'follow')
  })
})

describe('melee reflex skip (one swing per tick)', () => {
  it('exports the swing and equipGear helpers for the tick reflex', () => {
    assert.equal(typeof fight.swing, 'function')
    assert.equal(typeof fight.equipGear, 'function')
  })

  it('skips its own swing when the reflex swung this tick, at any mob', () => {
    const bot = mockBot()
    // different mob than fight holds: the arm still swung only once.
    fight(bot, { lastGoalKey: '', reflexSwung: true }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 2) })
    assert.equal(bot.calls.attack, 0)
  })

  it('swings when the reflex did not fire this tick', () => {
    const bot = mockBot()
    fight(bot, { lastGoalKey: '', reflexSwung: false }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 2) })
    assert.equal(bot.calls.attack, 1)
    const plain = mockBot()
    fight(plain, { lastGoalKey: '' }, playerEntity(10), { hostile: mobEntity(1, 'zombie', 2) })
    assert.equal(plain.calls.attack, 1) // direct callers set no reflex flag
  })

  it('skips the given-up-branch swing on a same-tick reflex swing', () => {
    const bot = mockBot()
    const ctx = { lastGoalKey: '', fightGivenUpId: 1, reflexSwung: true }
    bot.entities = { 1: mobEntity(1, 'zombie', 2) }
    fight(bot, ctx, playerEntity(10), { hostile: mobEntity(1, 'zombie', 2) })
    assert.equal(bot.calls.attack, 0)
    assert.equal(ctx.fightGivenUpId, null) // latch still clears for re-engage
  })
})

describe('equipGear', () => {
  function gearBot(items, slots) {
    const bot = mockBot()
    bot._items = items
    bot.inventory.slots = slots || []
    const seen = []
    bot.equip = (item, dest) => { seen.push([item, dest]) }
    return { bot, seen }
  }

  it('equips sword to hand and chestplate to torso', async () => {
    const sword = { name: 'iron_sword' }
    const chest = { name: 'iron_chestplate' }
    const { bot, seen } = gearBot([sword, chest])
    await fight.equipGear(bot)
    assert.deepEqual(seen, [[sword, 'hand'], [chest, 'torso']])
  })

  it('equips the full iron set to the right destinations', async () => {
    const kit = [{ name: 'iron_sword' }, { name: 'iron_helmet' }, { name: 'iron_chestplate' }, { name: 'iron_leggings' }, { name: 'iron_boots' }]
    const { bot, seen } = gearBot(kit)
    await fight.equipGear(bot)
    assert.deepEqual(seen, [[kit[0], 'hand'], [kit[1], 'head'], [kit[2], 'torso'], [kit[3], 'legs'], [kit[4], 'feet']])
  })

  it('skips armor slots that are already filled', async () => {
    const sword = { name: 'iron_sword' }
    const chest = { name: 'iron_chestplate' }
    const slots = []
    slots[6] = { name: 'iron_chestplate' } // torso already geared
    const { bot, seen } = gearBot([sword, chest], slots)
    await fight.equipGear(bot)
    assert.deepEqual(seen, [[sword, 'hand']])
  })

  it('does not touch inventory when the bot cannot equip', async () => {
    // The !bot.inventory half needs no test: without it, items() throws
    // inside gearBatch's try and is swallowed, same observable behaviour.
    let asked = false
    await fight.equipGear({ inventory: { items: () => { asked = true; return [{ name: 'iron_sword' }] } } })
    assert.equal(asked, false)
  })

  it('serialises concurrent batches instead of interleaving clicks', async () => {
    // One mineflayer equip is two window clicks sharing a cursor: fire two
    // batches at once and each equip must finish before the next starts.
    const order = []
    const bot = mockBot()
    bot._items = [{ name: 'iron_sword' }, { name: 'iron_chestplate' }]
    bot.inventory.slots = []
    bot.equip = async (item, dest) => {
      order.push(`start:${dest}`)
      await new Promise((resolve) => setImmediate(resolve))
      order.push(`end:${dest}`)
    }
    await Promise.all([fight.equipGear(bot), fight.equipGear(bot)])
    assert.deepEqual(order, ['start:hand', 'end:hand', 'start:torso', 'end:torso', 'start:hand', 'end:hand', 'start:torso', 'end:torso'])
  })
})

describe('stationary melee (h0lo.145)', () => {
  for (const reason of ['hurt', 'movement', 'timeout', 'new threat']) {
    it('releases work and re-engages on ' + reason, async t => {
      let now = 100000
      t.mock.method(Date, 'now', () => now)
      const bot = mockBot()
      bot.entities[1] = mobEntity(1, 'spider', 2)
      bot._items = [{ name: 'stone_sword', count: 1 }]
      const ticker = createTicker({ bot, brain: stubBrain, autonomous: true })
      bot._tickerCtx.work = true
      t.after(() => ticker.destroy())
      const tick = async () => {
        now += 1000
        return (await ticker.tick()).decision?.action
      }
      for (let i = 0; i <= 20; i++) assert.equal(await tick(), 'fight')
      assert.notEqual(await tick(), 'fight')
      assert.equal(bot._tickerCtx.lastHostileSnap.count, 1)
      if (reason === 'hurt') bot.health -= 2
      if (reason === 'movement') bot.entities[1].position.x = 1
      if (reason === 'timeout') now += 30000
      if (reason === 'new threat') bot.entities[2] = mobEntity(2, 'zombie', 2.5)
      assert.equal(await tick(), 'fight')
      assert.equal(bot._tickerCtx.fightId, reason === 'new threat' ? 2 : 1)
    })
  }
  it('attributes standing combat to fight even over a prior survival wait', t => {
    const log = t.mock.method(console, 'log', () => {})
    const bot = mockBot()
    const ctx = { step: 'heal', wait: { reason: 'heal' } }
    for (const now of [1, 60001]) require('../src/stall-status').observe(bot, ctx, { action: 'fight', source: 'stub' }, now)
    assert.match(log.mock.calls.at(-1).arguments[0], /reason=fight secs=60 .*action=fight step=heal/)
  })
})

it('a failed covered chase yields to food and stays visible to danger checks', t => {
  const prev = process.env.BOT_BODY
  t.after(() => { if (prev === undefined) delete process.env.BOT_BODY; else process.env.BOT_BODY = prev })
  process.env.BOT_BODY = 'baritone'
  const Vec3 = require('vec3')
  const solid = { position: new Vec3(-135, 69, 407), boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
  for (const change of ['hit', 'open', 'rise', 'partial', 'expired', 'drowned']) {
    const bot = mockBot()
    bot.food = change === 'drowned' ? 16 : 7
    bot.entity = { onGround: true, position: new Vec3(-133, 70, 407) }
    const mob = mobEntity(1, change === 'drowned' ? 'drowned' : 'zombie', 0, { position: new Vec3(-137, 65, 408) })
    bot.entities = { 1: mob }
    bot.blockAt = () => solid
    bot.world = { raycast: () => solid }
    const ctx = { work: true, lastGoalKey: 'fight:1', lastPathStatus: 'noPath' }
    const { goals } = require('mineflayer-pathfinder')
    bot.pathfinder.goal = new goals.GoalNear(1, 2, 3, 1)
    fight(bot, ctx, null, { hostile: mob })
    assert.equal(fight.spentMelee(bot, ctx), null)
    assert.equal(bot.calls.setGoal, 0)
    bot.pathfinder.goal = new goals.GoalFollow(mob, 2)
    fight(bot, ctx, null, { hostile: mob })
    assert.equal(fight.spentMelee(bot, ctx), 1)
    bot.entities[2] = mobEntity(2, 'skeleton', 0, { position: new Vec3(-139, 70, 407) })
    const state = buildState(bot, null, null, null, fight.spentMelee(bot, ctx))
    assert.equal(state.hostile.id, 2)
    assert.equal(state.nearby_hostiles, 2)
    if (change === 'hit') ctx.lastHurtAt = Date.now()
    if (change === 'open') bot.world.raycast = () => null
    if (change === 'rise' || change === 'drowned') mob.position.y++
    if (change === 'partial') bot.world.raycast = () => ({ ...solid, shapes: [] })
    if (change === 'expired') ctx.coveredChase.until = 0
    assert.equal(fight.spentMelee(bot, ctx), null)
  }
})

it('releases work after a spider paces across swing range without a hit', t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const bot = mockBot()
  const ctx = { work: true }
  for (let i = 0; i <= 46; i++) {
    const hostile = bot.entities[1] = mobEntity(1, 'spider', i % 2 ? 2.9 : 3.6)
    fight(bot, ctx, null, { hostile })
    now += 1000
  }
  assert.equal(fight.spentMelee(bot, ctx), 1)
  bot.entities[1] = mobEntity(1, 'spider', 2)
  assert.equal(fight.spentMelee(bot, ctx), null)
  fight(bot, ctx, null, { hostile: bot.entities[1] })
  bot.entities[1] = mobEntity(1, 'spider', 4)
  assert.equal(fight.spentMelee(bot, ctx), 1)
  ctx.lastHurtAt = now
  assert.equal(fight.spentMelee(bot, ctx), null)
})
