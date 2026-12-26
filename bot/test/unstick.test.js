'use strict'

// idkcraft-u04q: the 8hx3 escalation for a v2 step stuck on noPath.
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const body = require('../src/body')
const stuck = require('../src/stuck')
const unstick = require('../src/behaviours/unstick')
const recover = require('../src/behaviours/recover')
const unreachable = require('../src/unreachable')

const env = { BOT_BODY: process.env.BOT_BODY, LLM_ESCALATION: process.env.LLM_ESCALATION }
beforeEach(() => { process.env.BOT_BODY = 'baritone'; process.env.LLM_ESCALATION = '1' })
afterEach(() => { for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)) }

// Flat dirt floor at y=63, a 2-high dirt wall at x=2 between the bot (0,64,0) and the farm goal (4,64,0).
function fixture(plans, wall = 'dirt', local = null, edit = null) {
  const map = new Map(), key = (p) => `${p.x},${p.y},${p.z}`
  const set = (p, n) => map.set(key(p), n)
  for (let dz = -3; dz <= 3; dz++) { set({ x: 2, y: 64, z: dz }, wall); set({ x: 2, y: 65, z: dz }, wall) }
  if (!local) for (const [x, z] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    set({ x, y: 64, z }, 'bedrock')
    set({ x, y: 65, z }, 'bedrock')
  }
  const calls = { esc: [], digs: [], places: [], chat: [], movement: [], modelWalks: [], rungs: [] }
  const shovel = { name: 'stone_shovel', type: 273, count: 1 }
  const bot = {
    entity: { onGround: true, position: new Vec3(0.5, 64, 0.5) },
    inventory: { items: () => [shovel] }, heldItem: shovel, players: {}, world: {},
    blockAt: (p) => {
      const name = map.get(key(p)) || (p.y < 64 ? 'dirt' : 'air')
      return { name, position: new Vec3(p.x, p.y, p.z), boundingBox: name === 'air' ? 'empty' : 'block' }
    },
    pathfinder: {
      goal: null, isMoving: () => false,
      movements: { canDig: true, allowParkour: true, allowSprinting: true, exclusionAreasBreak: [], exclusionAreasPlace: [] },
      setMovements(movements) { this.movements = movements },
      setGoal(g) {
        this.goal = g
        if (g instanceof goals.GoalNear && g.x !== 4) {
          calls.movement.push([g.x, g.y, g.z])
          if (local === 'move') bot.entity.position = new Vec3(g.x, g.y, g.z)
        }
        if (g instanceof goals.GoalBlock) {
          calls.modelWalks.push({ goal: [g.x, g.y, g.z], canDig: this.movements.canDig, place: this.movements.allow1by1towers,
            strict: this.movements.strictNoBreak, parkour: this.movements.allowParkour })
          if (wall === 'air') bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5)
          else ctx.lastPathStatus = 'noPath'
        }
        // h0lo.70 rungs: the editing walk to the goal, then sideways detours.
        if ((g instanceof goals.GoalNear && g.x === 4) || g instanceof goals.GoalNearXZ) {
          calls.rungs.push({ goal: g.constructor.name, x: g.x, z: g.z, canDig: this.movements.canDig, strict: !!this.movements.strictNoBreak })
          if (edit && edit(g, this.movements)) bot.entity.position = new Vec3(g.x + 0.5, g.y ?? 64, g.z + 0.5)
          else ctx.lastPathStatus = 'noPath'
        }
      },
      bestHarvestTool: () => shovel,
    },
    equip: async (it) => { bot.heldItem = it },
    setControlState: () => {},
    dig: async (b) => { calls.digs.push(key(b.position)); set(b.position, 'air') },
    placeBlock: async (ref, face) => { calls.places.push(key(ref.position.plus(face))) },
    chat: (t) => calls.chat.push(t),
  }
  const ctx = { work: true, step: 'farm', stepStatus: 'running', lastPathStatus: 'noPath',
    brain: { escalate: async (obs) => { calls.esc.push(obs); return plans(obs, calls.esc.length) } } }
  bot.pathfinder.goal = new goals.GoalNear(4, 64, 0, 1)
  return { bot, ctx, calls, set }
}
const R = 9 // h0lo.70: ticks the four failing rungs take before the model
async function ticks(f, n, fight = false) {
  let owned = false
  for (let i = 0; i < n; i++) {
    body.claimBody(f.bot, f.ctx, body.pickOwner(f.ctx))
    owned = unstick.tick(f.bot, f.ctx, fight)
    if (owned === 'recover') {
      body.claimBody(f.bot, f.ctx, 'recover')
      await recover.decide(f.bot, f.ctx, {}, null, unstick.localTrial(f.ctx))
      recover.run(f.bot, f.ctx)
    }
    await settle()
  }
  return owned
}

describe('unstick: LLM escalation for a stuck v2 step (u04q)', () => {
  it('leaves a no-edit ledger walk to tidy through its 20 tick timeout', async () => {
    const f = fixture(() => { throw Error('unexpected model call') })
    const goal = f.bot.pathfinder.goal
    goal.tidyWalk = true
    f.ctx.step = 'tidy'
    f.ctx.tidy = { gen: f.ctx.stepGen, walkGoal: goal }
    for (let i = 0; i < 20; i++) assert.equal(await ticks(f, 1), false)
    assert.equal(f.bot.pathfinder.goal, goal)
    assert.equal(f.calls.movement.length, 0)
  })

  it('does not escalate a cleared no-edit heal approach', async () => {
    const f = fixture(() => { throw Error('unexpected model call') })
    f.ctx.step = 'heal'
    const goal = f.bot.pathfinder.goal
    goal.tidyWalk = true
    assert.equal(await ticks(f, 1), false)
    f.bot.pathfinder.goal = null
    require('../src/step').stepFailed(f.ctx, 'unreachable')
    unstick.noteUnreachable(f.bot, f.ctx, goal)
    assert.equal(await ticks(f, 1), false)
  })

  it('executes a successful local sidestep with the provider flag on or off', async () => {
    for (const enabled of ['1', '0']) {
      process.env.LLM_ESCALATION = enabled
      const f = fixture(() => { throw Error('local progress must not prompt the model') }, 'dirt', 'move')
      await ticks(f, unstick.NOPATH_TICKS + 3)
      assert.equal(f.calls.movement.length, 1)
      assert.ok(f.bot.entity.position.distanceTo(new Vec3(0.5, 64, 0.5)) > 1)
      assert.equal(f.calls.esc.length, 0)
      assert.equal(f.ctx.stepStatus, 'running')
    }
  })

  it('off by default: the rungs run without a model, then the step fails unreachable with one line', async () => {
    delete process.env.LLM_ESCALATION
    const f = fixture(() => ({ plan: [] }))
    assert.equal(await ticks(f, 15 + R), false)
    assert.equal(f.calls.esc.length, 0)
    assert.deepEqual(f.calls.rungs.map(r => r.goal), ['GoalNear', 'GoalNearXZ', 'GoalNearXZ', 'GoalNearXZ'])
    assert.ok(f.calls.rungs.every(r => r.canDig === true && !r.strict), 'rungs walk with editing on')
    assert.equal(f.ctx.stepStatus, 'failed:unreachable')
    assert.equal(f.calls.chat.filter(t => /back to 4,64,0 later/.test(t)).length, 1, f.calls.chat.join('|'))
  })

  it('(h0lo.82) perched far above a target every rung refuses: descends instead of failing unreachable', async () => {
    delete process.env.LLM_ESCALATION
    const f = fixture(() => ({ plan: [] }))
    f.bot.pathfinder.goal = new goals.GoalNear(4, 54, 0, 1)
    await ticks(f, 15 + R)
    assert.equal(f.ctx.stranded?.forced, true)
    assert.equal(f.ctx.stranded.groundY, 54)
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(f.calls.chat.length, 0)
  })

  it('(h0lo.70) the editing walk reaches the goal without a model call', async () => {
    const f = fixture(() => { throw Error('rung arrival must not prompt the model') }, 'dirt', null, (g, m) => g.constructor.name === 'GoalNear' && m.canDig)
    await ticks(f, unstick.NOPATH_TICKS + 4)
    assert.equal(f.calls.esc.length, 0)
    assert.equal(Math.floor(f.bot.entity.position.x), 4)
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(f.calls.chat.length, 0)
  })

  it('(h0lo.70) a detour arrival repositions and hands the body back', async () => {
    const f = fixture(() => { throw Error('detour arrival must not prompt the model') }, 'dirt', null, (g) => g.constructor.name === 'GoalNearXZ')
    await ticks(f, unstick.NOPATH_TICKS + 6)
    assert.equal(f.calls.esc.length, 0)
    assert.equal(f.calls.rungs.length, 2)
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(unstick.tick(f.bot, f.ctx), false)
  })

  it('(a) after local exhaustion and the rungs the model walk arrives with editing allowed', async () => {
    const f = fixture(() => ({ plan: [{ op: 'walk_to', x: 4, y: 64, z: 0 }] }), 'air')
    assert.equal(await ticks(f, unstick.NOPATH_TICKS - 1), false, 'a short noPath streak never escalates')
    await ticks(f, 8 + R)
    assert.equal(f.calls.esc.length, 1)
    assert.deepEqual(f.calls.esc[0].target, { x: 4, y: 64, z: 0 })
    assert.equal(f.calls.esc[0].trigger, 'nopath')
    assert.ok(Array.isArray(f.calls.esc[0].bot_grid))
    assert.deepEqual(f.calls.digs, [])
    assert.equal(f.calls.modelWalks.length, 1)
    assert.deepEqual(f.calls.modelWalks[0].goal, [4, 64, 0])
    assert.equal(f.calls.modelWalks[0].canDig, true)
    assert.equal(f.calls.modelWalks[0].strict, false)
    assert.equal(Math.floor(f.bot.entity.position.x), 4)
    assert.equal(f.ctx.step, 'farm')
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(unstick.tick(f.bot, f.ctx), false, 'episode over: the step owns the body again')
  })

  it('(a2) a step that failed:unreachable is lifted back to running once reached', async () => {
    const f = fixture(() => ({ plan: [{ op: 'walk_to', x: 4, y: 64, z: 0 }] }), 'air')
    f.ctx.lastPathStatus = 'success'
    await ticks(f, 1) // remembers the goal
    f.bot.pathfinder.goal = null
    f.ctx.stepStatus = 'failed:unreachable'
    await ticks(f, 8 + R)
    assert.equal(f.calls.esc[0].trigger, 'unreachable')
    assert.equal(f.ctx.stepStatus, 'running')
  })

  it('still asks once when the grounded body is adjacent to a blocked exact goal', async () => {
    const f = fixture(() => ({ plan: [] }))
    f.bot.pathfinder.goal = new goals.GoalBlock(1, 64, 0)
    await ticks(f, unstick.NOPATH_TICKS + 3 + R)
    assert.equal(f.bot.blockAt(new Vec3(1, 64, 0)).name, 'bedrock')
    assert.equal(f.calls.esc.length, 1)
    assert.deepEqual(f.calls.esc[0].target, { x: 1, y: 64, z: 0 })
  })

  it('resumes ordinary work after arriving at a distinct waypoint short of the exact goal', async () => {
    const f = fixture(() => ({ plan: [{ op: 'walk_to', x: 3, y: 64, z: 1 }] }), 'air')
    f.bot.pathfinder.goal = new goals.GoalNear(4, 64, 0, 0)
    await ticks(f, 1)
    f.ctx.stepStatus = 'failed:unreachable'
    f.bot.pathfinder.goal = null
    await ticks(f, 6 + R)
    assert.deepEqual(f.bot.entity.position, new Vec3(3.5, 64, 1.5))
    assert.equal(f.ctx.stepStatus, 'running')
    assert.equal(f.calls.esc.length, 1)
    assert.equal(f.calls.chat.some(t => /please help/.test(t)), false)
  })

  it('keeps its one request available if exact arrival occurs before asking', async () => {
    const f = fixture(() => ({ plan: [] }))
    f.bot.pathfinder.goal = new goals.GoalBlock(1, 64, 0)
    await ticks(f, unstick.NOPATH_TICKS) // local menu exhausts
    f.bot.entity.position = new Vec3(1.5, 64, 0.5)
    await ticks(f, 1)
    assert.equal(f.calls.esc.length, 0)

    f.bot.entity.position = new Vec3(0.5, 64, 0.5)
    f.bot.pathfinder.goal = new goals.GoalBlock(1, 64, 0)
    await ticks(f, unstick.NOPATH_TICKS + 2 + R)
    assert.equal(f.calls.esc.length, 1)
  })

  it('(b) refuses a protected primitive and does not request another plan', async () => {
    const f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 64, z: 0 }] }), 'chest')
    await ticks(f, unstick.NOPATH_TICKS + 6 + R)
    assert.equal(f.calls.digs.length, 0)
    assert.equal(f.calls.esc.length, 1)
  })

  it('(c) cap and cooldown: one call, then the step fails with one owner line', async () => {
    const f = fixture(() => ({ plan: [{ op: 'wait', s: 0 }] }))
    const clock = Date.now
    let now = clock() + 2 * 3600000 // past the per-target owner-line hour of earlier tests
    try {
      Date.now = () => now
      for (let i = 0; i < 40; i++) { await ticks(f, 1); now += 1500 }
    } finally { Date.now = clock }
    assert.equal(f.calls.esc.length, unstick.MAX_CALLS)
    assert.equal(f.calls.chat.filter((t) => /back to .* later/.test(t)).length, 1, f.calls.chat.join('|')); assert.equal(f.ctx.stepStatus, 'failed:unreachable')
  })

  it('lets the first unreachable target retarget and remembers failed local execution across a passive retry', async () => {
    const f = fixture(() => ({ plan: [] }), 'dirt', 'blocked')
    const target = f.bot.pathfinder.goal
    assert.equal(await ticks(f, 1), false)
    assert.equal(unreachable.tick(f.bot, f.ctx), false)
    assert.equal(await ticks(f, 1), false)
    assert.equal(unreachable.tick(f.bot, f.ctx), true)
    unstick.noteUnreachable(f.bot, f.ctx, target)
    assert.equal(f.calls.esc.length, 0)

    f.ctx.stepGen = 1
    f.ctx.stepStatus = 'running'
    f.bot.pathfinder.goal = new goals.GoalNear(4, 64, 0, 1)
    assert.equal(await ticks(f, 1), 'recover')
    for (let i = 0; f.ctx.recovery.status === 'running' && i < 20; i++) await ticks(f, 1)
    assert.equal(f.ctx.recovery.status, 'failed:no-progress')
    assert.equal(f.calls.esc.length, 0)
    assert.equal(f.calls.movement.length, 1)

    assert.equal(await ticks(f, 1, true), false, 'watchdog yields the old attempt before consuming its result')
    f.ctx.stepGen = 2
    body.claimBody(f.bot, f.ctx, 'work')
    f.bot.pathfinder.goal = new goals.GoalNear(4, 64, 0, 1)
    await ticks(f, 5 + R)
    assert.equal(f.calls.movement.length, 1, 'a retried generation must not repeat the exhausted local action')
    assert.equal(f.calls.esc.length, 1)
    assert.deepEqual(f.calls.esc[0].target, { x: 4, y: 64, z: 0 })
    assert.match(f.calls.esc[0].history.join(' '), /local sidestep -> failed:no-progress/)

    f.ctx.stepGen = 3
    const clock = Date.now
    try {
      const later = clock() + unstick.COOLDOWN_MS + 1000
      Date.now = () => later
      assert.equal(stuck.request(f.bot, f.ctx, 'no-displacement', new Vec3(4, 64, 0), 'retry'), true)
      assert.equal(await ticks(f, 1), false)
      assert.equal(f.ctx.stuck, null, 'the legacy recover path cannot re-escalate the same stuck target')
      assert.equal(f.calls.esc.length, 1, 'elapsed time without relocation does not purchase another plan')
    } finally { Date.now = clock }
  })

  it('lets an owned quarry continue without generic recovery', async () => {
    const f = fixture(() => { throw Error('quarry must retain the body') }, 'dirt', 'move')
    f.ctx.step = 'castlefetch'
    f.ctx.castleFetch = { quarryTrip: { mode: 'face' } }
    assert.equal(await ticks(f, unstick.NOPATH_TICKS + 4), false)
    assert.equal(f.calls.movement.length, 0)
    assert.equal(f.calls.esc.length, 0)
  })

  it('(d) fight preempts mid-plan: nothing runs after it', async () => {
    const f = fixture(() => ({ plan: [{ op: 'wait', s: 5 }, { op: 'walk_to', x: 4, y: 64, z: 0 }] }), 'air')
    await ticks(f, unstick.NOPATH_TICKS + 2 + R)
    assert.equal(f.calls.esc.length, 1)
    assert.equal(await ticks(f, 1, true), false)
    await new Promise((r) => setTimeout(r, 10))
    await ticks(f, 3)
    assert.equal(f.calls.modelWalks.length, 0)
  })

  it('(e) castle step escalates only once the bot has not moved for BOXED_MS', async () => {
    const f = fixture(() => ({ plan: [{ op: 'wait', s: 0 }] }))
    f.ctx.step = 'castle'
    const clock = Date.now
    let now = clock()
    try {
      Date.now = () => now
      await ticks(f, unstick.NOPATH_TICKS + 2 + R)
      assert.equal(f.calls.esc.length, 0, 'castle owns its own cells until boxed')
      now += 121000
      await ticks(f, 2 + R)
    } finally { Date.now = clock }
    assert.equal(f.calls.esc.length, 1)
  })
})

describe('unstick: terrain edits from the model plan (h0lo.70)', () => {
  it('digs natural terrain via the guarded primitive', async () => {
    const f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 64, z: 0 }, { op: 'place', item: 'dirt', x: 1, y: 66, z: 0 }] }), 'dirt')
    await ticks(f, unstick.NOPATH_TICKS + 8 + R)
    assert.deepEqual(f.calls.digs, ['2,64,0'])
    assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, 'air')
  })

  it('refuses a player-built block and a house wall cell', async () => {
    for (const [wall, home] of [['white_wool', null], ['dirt', { site: { x: 2, y: 64, z: 0 }, interior: { min: { x: 3, y: 64, z: -1 }, max: { x: 5, y: 66, z: 1 } } }]]) {
      const f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 64, z: 0 }] }), wall)
      if (home) f.ctx.home = home
      await ticks(f, unstick.NOPATH_TICKS + 8 + R)
      assert.deepEqual(f.calls.digs, [], wall)
      assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, wall)
    }
  })

  it('digs a block the bot ledgered itself', async () => {
    const f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 64, z: 0 }] }), 'oak_planks')
    f.ctx.litter = [{ x: 2, y: 64, z: 0, name: 'oak_planks' }]
    await ticks(f, unstick.NOPATH_TICKS + 8 + R)
    assert.deepEqual(f.calls.digs, ['2,64,0'])
  })

  it('(h0lo.73) refuses a castle wall cell', async () => {
    const f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 64, z: 0 }] }), 'cobblestone')
    f.ctx.castle = { site: { x: 2, y: 64, z: -1 }, rot: 0, phase: 'body' }
    await ticks(f, unstick.NOPATH_TICKS + 8 + R)
    assert.deepEqual(f.calls.digs, [])
    assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, 'cobblestone')
  })

  it('(h0lo.73) refills the cells a plan dug once the bot arrives, same block or natural equivalent', async () => {
    for (const [wall, pack, want] of [['dirt', 'dirt', 'dirt'], ['grass_block', 'dirt', 'dirt']]) {
      let f = null
      f = fixture(() => ({ plan: [{ op: 'dig', x: 2, y: 65, z: 0 }, { op: 'dig', x: 2, y: 64, z: 0 }] }), wall, null,
        (g) => g.constructor.name === 'GoalNear' && f.bot.blockAt(new Vec3(2, 64, 0)).name === 'air')
      const shovel = f.bot.heldItem
      f.bot.inventory.items = () => [shovel, { name: pack, type: 1, count: 8 }]
      f.bot.placeBlock = async (ref, face) => { f.calls.places.push(ref.position.plus(face).toString()); f.set(ref.position.plus(face), f.bot.heldItem.name) }
      await ticks(f, unstick.NOPATH_TICKS + 14 + R)
      assert.equal(f.calls.esc.length, 1)
      assert.equal(Math.floor(f.bot.entity.position.x), 4, wall)
      assert.equal(f.calls.places.length, 2, `${wall}: ${f.calls.places.join('|')}`)
      assert.equal(f.bot.blockAt(new Vec3(2, 64, 0)).name, want)
      assert.equal(f.bot.blockAt(new Vec3(2, 65, 0)).name, want)
      assert.equal(f.ctx.unstickRestore, false)
      assert.equal(unstick.tick(f.bot, f.ctx), false, 'episode over after the refill')
    }
  })
})

describe('unstick: owner orders get the same ladder (h0lo.73)', () => {
  const ORDERS = [
    ['gocastle', () => ({ phase: 'walk' })],
    ['comehome', () => ({ phase: 'walk' })],
    ['lead', () => ({ name: 'iron_ore', pos: { x: 4, y: 64, z: 0 } })],
    ['bring', () => ({ name: 'oak_log' })],
    ['flat', () => ({ parked: false })],
  ]
  function order(f, name, val) {
    f.ctx.step = null
    f.ctx.work = false
    f.ctx[name] = val()
  }

  it('the ladder walk reaches the order target without a model call', async () => {
    for (const [name, val] of ORDERS) {
      const f = fixture(() => { throw Error(`${name}: rung arrival must not prompt the model`) }, 'dirt', null,
        (g) => g.constructor.name === 'GoalNear')
      order(f, name, val)
      await ticks(f, unstick.NOPATH_TICKS + 4)
      assert.equal(f.calls.esc.length, 0, name)
      assert.equal(Math.floor(f.bot.entity.position.x), 4, `${name}: ${JSON.stringify(f.calls.rungs)}`)
      assert.equal(f.calls.chat.length, 0, name)
    }
  })

  it('pit, gap and cliff targets: the editing walk gets there and the episode ends reached', async () => {
    for (const [shape, goal] of [['pit', [4, 61, 0]], ['gap', [4, 64, 0]], ['cliff', [4, 70, 0]]]) {
      for (const name of ['farm', 'lead']) {
        const f = fixture(() => { throw Error('no model') }, 'dirt', null, (g, m) => g.constructor.name === 'GoalNear' && m.canDig && !m.strictNoBreak)
        if (shape === 'gap') for (let x = 1; x <= 3; x++) for (let y = 55; y < 64; y++) f.set({ x, y, z: 0 }, 'air')
        f.bot.pathfinder.goal = new goals.GoalNear(goal[0], goal[1], goal[2], 1)
        if (name !== 'farm') order(f, name, () => ({ name: 'iron_ore', pos: { x: goal[0], y: goal[1], z: goal[2] } }))
        await ticks(f, unstick.NOPATH_TICKS + 4)
        assert.equal(f.calls.esc.length, 0, `${shape}/${name}`)
        assert.deepEqual([Math.floor(f.bot.entity.position.x), Math.floor(f.bot.entity.position.y)], [goal[0], goal[1]], `${shape}/${name}`)
        assert.equal(unstick.tick(f.bot, f.ctx), false, `${shape}/${name}: episode ended`)
      }
    }
  })

  it('come home / go castle ladder walks keep Baritone breaks off (player fence, bed, door survive)', async () => {
    for (const name of ['comehome', 'gocastle']) {
      const f = fixture(() => ({ plan: [] }), 'oak_fence')
      f.set({ x: 2, y: 65, z: 0 }, 'red_bed')
      order(f, name, () => ({ phase: 'walk' }))
      await ticks(f, unstick.NOPATH_TICKS + 4)
      assert.ok(f.calls.rungs.length >= 1, name)
      assert.ok(f.calls.rungs.every((r) => r.canDig === false), `${name}: ${JSON.stringify(f.calls.rungs)}`)
      assert.deepEqual(f.calls.digs, [], name)
    }
  })

  it('an open own-break window skips the editing walk (detours only)', async () => {
    delete process.env.LLM_ESCALATION
    const f = fixture(() => ({ plan: [] }))
    f.ctx.ownBreakUntil = Date.now() + 3600000
    await ticks(f, 15 + R)
    assert.deepEqual(f.calls.rungs.map((r) => r.goal), ['GoalNearXZ', 'GoalNearXZ', 'GoalNearXZ'])
  })

  it('an XZ-only order goal (flat travel, unloaded castle entrance) also starts the ladder', async () => {
    const xz = new goals.GoalNearXZ(4, 0, 1)
    const f = fixture(() => { throw Error('no model') }, 'dirt', null, (g, m) => g === xz && m.canDig)
    f.bot.pathfinder.goal = xz
    order(f, 'flat', () => ({ parked: false }))
    await ticks(f, unstick.NOPATH_TICKS + 4)
    assert.equal(f.calls.esc.length, 0)
    assert.equal(Math.floor(f.bot.entity.position.x), 4, JSON.stringify(f.calls.rungs))
  })

  it('a reissued order gets a fresh ladder budget', async () => {
    delete process.env.LLM_ESCALATION
    const f = fixture(() => ({ plan: [] }))
    order(f, 'gocastle', () => ({ phase: 'walk' }))
    await ticks(f, 15 + R)
    assert.equal(f.calls.rungs.length, 4)
    f.ctx.gocastle = { phase: 'walk' }
    f.ctx.lastPathStatus = 'noPath'
    f.bot.pathfinder.goal = new goals.GoalNear(4, 64, 0, 1)
    await ticks(f, 15 + R)
    assert.equal(f.calls.rungs.length, 8)
  })

  it('a sealed order target ends the ladder without failing the stale work step or chatting', async () => {
    delete process.env.LLM_ESCALATION
    for (const [name, val] of ORDERS) {
      const f = fixture(() => ({ plan: [] }))
      order(f, name, val)
      f.ctx.stepStatus = 'running'
      await ticks(f, 15 + R)
      assert.equal(f.calls.rungs.length, 4, name)
      assert.equal(f.ctx.stepStatus, 'running', name)
      assert.deepEqual(f.calls.chat, [], name)
      assert.equal(await ticks(f, 3), false, `${name}: the order's own path owns the body again`)
    }
  })
})
