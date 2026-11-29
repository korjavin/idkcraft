'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Vec3 = require('vec3')
const { createTicker, runOnce } = require('../src/index')
const { defend, installDefense } = require('../src/standalone')
const { startStandaloneCastleSearch } = require('../src/chat')

it('ignores commands and outgoing chatter and replies to a greeting after two seconds', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  const bot = Object.assign(new EventEmitter(), { chat: (m) => sent.push(m), loadPlugin() {} })
  void runOnce({ username: 'Solo', brain: {}, standalone: true, followName: 'Owner', createBot: () => bot })
  bot.emit('login')
  bot.chat('building')
  bot.emit('chat', 'Owner', 'follow me')
  bot.emit('chat', 'Owner', 'stop')
  bot.emit('chat', 'Solo', 'hi')
  assert.equal(bot._tickerCtx.autonomous, true)
  assert.equal(bot._tickerCtx.paused, false)
  assert.deepEqual(sent, [])
  bot.emit('chat', 'Visitor', 'Хай!')
  t.mock.timers.tick(1999)
  assert.deepEqual(sent, [])
  t.mock.timers.tick(1)
  assert.deepEqual(sent, ['Хай'])
})

it('searches for a castle only after the home is built and limits repeated searches', () => {
  const bot = { entity: { position: new Vec3(0, 64, 0) } }
  const ctx = { home: { built: false, site: { x: 0, y: 64, z: 0 } }, ordersTicker: {} }
  startStandaloneCastleSearch(bot, ctx, 1000)
  assert.equal(ctx.pendingSearch, undefined)
  ctx.home.built = true
  startStandaloneCastleSearch(bot, ctx, 1000)
  assert.equal(ctx.pendingSearch.kind, 'castle')
  assert.equal(ctx.pendingSearch.cursor.reject(ctx.home.site, 0), true)
  ctx.pendingSearch = null
  startStandaloneCastleSearch(bot, ctx, 1001)
  assert.equal(ctx.pendingSearch, null)
})

it('flees an identified attacker before fighting back if the route fails', async () => {
  const swings = []
  const pathfinder = { setGoal(goal) { this.goal = goal } }
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0, 64, 0) }, pathfinder, lookAt() {},
    attack: (who) => swings.push(who),
  })
  const ctx = { lastGoalKey: '' }
  const attacker = { type: 'player', id: 1, position: new Vec3(2, 64, 0) }
  installDefense(bot, ctx, () => 1000)
  bot.emit('entityHurt', bot.entity)
  assert.equal(defend(bot, ctx, 1000), null)
  bot.emit('entityHurt', bot.entity, attacker)
  assert.equal(defend(bot, ctx, 1000), 'flee')
  assert.ok(pathfinder.goal.x < 0)
  assert.deepEqual(swings, [])
  ctx.lastPathStatus = 'noPath'
  assert.equal(defend(bot, ctx, 2000), 'flee')
  const secondGoal = pathfinder.goal
  assert.equal(ctx.lastPathStatus, 'none')
  assert.equal(defend(bot, ctx, 3000), 'flee')
  assert.equal(pathfinder.goal, secondGoal)
  ctx.lastPathStatus = 'noPath'
  assert.equal(defend(bot, ctx, 4000), 'flee')
  assert.equal(ctx.lastPathStatus, 'none')
  ctx.lastPathStatus = 'noPath'
  assert.equal(defend(bot, ctx, 5000), 'fight')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(swings, [attacker])
  attacker.position = new Vec3(15, 64, 0)
  assert.equal(defend(bot, ctx, 6000), null)
})

it('surfaces during an attack and retries the interrupted escape route', async () => {
  let now = 1000
  const controls = {}
  const pathfinder = {
    setGoal(goal) { this.goal = goal },
    isMoving: () => false,
  }
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0, 64, 0), isInWater: false },
    pathfinder,
    entities: {},
    players: {},
    oxygenLevel: 20,
    setControlState: (key, value) => { controls[key] = value },
  })
  const ticker = createTicker({ bot, brain: {}, autonomous: true, standalone: true, now: () => now })
  ticker.work()
  installDefense(bot, bot._tickerCtx, () => now)
  bot.emit('entityHurt', bot.entity, { type: 'player', id: 1, position: new Vec3(2, 64, 0) })

  assert.equal((await ticker.tick()).decision.action, 'flee')
  assert.ok(pathfinder.goal.x < 0)
  bot.entity.isInWater = true
  bot.oxygenLevel = 6
  now = 2000
  assert.equal((await ticker.tick()).decision.action, 'breath')
  assert.equal(pathfinder.goal, null)
  assert.equal(controls.jump, true)

  bot.entity.isInWater = false
  bot.oxygenLevel = 20
  now = 7000
  assert.equal((await ticker.tick()).decision.action, 'flee')
  assert.ok(pathfinder.goal.x < 0)
  assert.equal(bot._tickerCtx.playerDefense.route, 0)
})
