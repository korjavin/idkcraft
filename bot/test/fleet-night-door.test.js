'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const home = require('../src/behaviours/home')
const task = require('../src/task')
const residence = require('../src/residence')
const enclosed = require('../src/enclosed')

process.env.BOT_BODY = 'baritone'
process.env.BOT_FLEET = 'a,b'

function house() {
  const castle = { site: new Vec3(0, 64, 0), phase: 'complete', blueprintVersion: 2, upkeepOwed: true }
  const dwelling = residence.castleHome(castle)
  const { inside, outside, door } = residence.of(dwelling).entrance(dwelling)
  let open = false
  function resident(username, cell, step) {
    const bot = {
      username, players: {}, entity: { position: cell.offset(0.5, 0, 0.5) },
      time: { timeOfDay: 18000, day: 1 }, inventory: { items: () => [] },
      pathfinder: { isMoving: () => false, setGoal() {} },
      blockAt: p => door.equals(p)
        ? { name: 'oak_door', position: door, getProperties: () => ({ open }) }
        : { name: 'air', position: p, boundingBox: 'empty' },
      activateBlock: async () => { open = !open },
      clearControlStates() {}, setControlState() {}, lookAt() {}, chat() {},
    }
    const ctx = { step, stepStatus: 'running', home: dwelling, castle, work: true, brain: {} }
    return { bot, ctx }
  }
  const a = resident('a', inside, 'stay')
  const b = resident('b', outside, 'gohome')
  a.bot.players.b = { entity: b.bot.entity }
  return { a, b, isOpen: () => open }
}

it('an escape grace at home leaves the night stay alone and dawn starts the exit', () => {
  const { a: { bot, ctx }, isOpen } = house()
  const t = Date.now()
  ctx.enclosedUntil = t + 300000
  task.genericTick(bot, ctx, t)
  task.genericTick(bot, ctx, t + task.goalWatchdogMs())
  assert.equal(ctx.stallGen.firedAt, undefined)
  assert.equal(enclosed.tick(bot, ctx, t), false)
  assert.equal(ctx.enclosedUntil, 0)
  home.stay(bot, ctx)
  bot.time.timeOfDay = 100
  home.stay(bot, ctx)
  assert.equal(isOpen(), true)
  assert.equal(ctx.stay.phase, 'open')
})

it('an outside or failed stay and a daytime exit still permit escape', () => {
  const { a, b } = house()
  b.ctx.step = 'stay'
  assert.equal(enclosed.safeStay(b.bot, b.ctx), false)
  a.ctx.stepStatus = 'failed:not-inside'
  assert.equal(enclosed.safeStay(a.bot, a.ctx), false)
  a.ctx.stepStatus = 'running'
  a.bot.time.timeOfDay = 6000
  assert.equal(enclosed.safeStay(a.bot, a.ctx), false)
})

for (const step of ['stay', 'gohome']) {
  it(step + ' lets a fleet peer enter before shutting their door', () => {
    const { a, b, isOpen } = house()
    a.ctx.step = step
    home.gohome(b.bot, b.ctx)
    assert.equal(isOpen(), true)
    home[step](a.bot, a.ctx)
    home.gohome(b.bot, b.ctx)
    assert.equal(b.ctx.gohome.phase, 'enter')
    b.bot.entity.position = a.bot.entity.position
    home[step](a.bot, a.ctx)
    assert.equal(isOpen(), false)
  })
}

it('a parked fleet peer cannot hold the door open indefinitely', () => {
  const { a, b, isOpen } = house()
  home.gohome(b.bot, b.ctx)
  for (let i = 0; i < 10; i++) home.stay(a.bot, a.ctx)
  assert.equal(isOpen(), false)
})

it('a castle return targets solid floor past an open shaft and waits for landing', () => {
  const { b: { bot, ctx } } = house()
  ctx.castle.fleetProject = 21
  const { inside, door } = residence.of(ctx.home).entrance(ctx.home)
  const landing = inside.plus(inside.minus(door))
  const read = bot.blockAt
  bot.blockAt = p => p.equals(landing.offset(0, -1, 0))
    ? { name: 'deepslate_tiles', boundingBox: 'block', stateId: 1 } : read(p)
  bot.pathfinder.movements = { canDig: true }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }
  home.gohome(bot, ctx)
  home.gohome(bot, ctx)
  const g = bot.pathfinder.goal
  assert.ok(g.isEnd(landing))
  assert.ok(!g.isEnd(inside))
  assert.equal(bot.pathfinder.movements.canDig, false)
  assert.equal(bot.pathfinder.movements.strictNoBreak, true)
  bot.entity.position = inside.offset(0.5, 0, 0.5)
  home.gohome(bot, ctx)
  assert.equal(ctx.gohome.phase, 'enter')
  bot.entity.onGround = true
  bot.entity.position = landing.offset(0.5, 0, 0.5)
  home.gohome(bot, ctx)
  assert.equal(ctx.gohome.enterPath, false)
})

for (const interrupted of [false, true]) {
  it('repairs the open threshold before entering, interrupted=' + interrupted, async () => {
    const { b: { bot, ctx } } = house()
    ctx.castle.fleetProject = 21
    const { inside, door } = residence.of(ctx.home).entrance(ctx.home)
    const floor = inside.offset(0, -1, 0)
    const anchor = floor.plus(inside.minus(door))
    const read = bot.blockAt
    const clicks = []
    bot.blockAt = p => p.equals(anchor) || clicks.some(c => c.equals(p))
      ? { position: p, name: 'deepslate_tiles', boundingBox: 'block', stateId: 1 } : read(p)
    bot.inventory.items = () => [{ name: 'dirt' }, { name: 'deepslate_tiles' }]
    bot.equip = async item => {
      bot.heldItem = item
      if (interrupted) ctx.gohome = null
    }
    bot.placeBlock = async (ref, face, opts) => {
      if (opts.canPlace()) clicks.push(ref.position.plus(face))
    }
    home.gohome(bot, ctx)
    home.gohome(bot, ctx)
    assert.equal(bot.pathfinder.goal, undefined)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bot.heldItem.name, 'deepslate_tiles')
    assert.deepEqual(clicks, interrupted ? [] : [floor])
  })
}

it('fills the shaft beside the repaired landing when peers crowd the door', async () => {
  const { b: { bot, ctx } } = house()
  ctx.castle.fleetProject = 21
  const { inside, door } = residence.of(ctx.home).entrance(ctx.home)
  const dir = inside.minus(door)
  const center = inside.offset(0, -1, 0)
  const side = center.offset(-dir.z, 0, dir.x)
  const read = bot.blockAt
  bot.blockAt = p => center.equals(p) ? { position: p, name: 'cobblestone', boundingBox: 'block' } : read(p)
  bot.inventory.items = () => [{ name: 'cobblestone' }]
  bot.equip = async item => { bot.heldItem = item }
  const clicks = []
  bot.placeBlock = async (ref, face) => clicks.push(ref.position.plus(face))
  home.gohome(bot, ctx)
  home.gohome(bot, ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(clicks, [side])
})
