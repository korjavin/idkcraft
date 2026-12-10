'use strict'
// idkcraft-h0lo.21: a stock-ahead trip ends inside the site zone and the
// ordinary decide hands the body back to the site, never on to a far leg.
const test = require('node:test')
const assert = require('node:assert/strict')
const goal = require('../src/goal')
const { SCOUT_RADIUS } = require('../src/goal-unlock')

const pos = (x, y, z) => ({ x, y, z, distanceTo: (q) => Math.hypot(x - q.x, y - q.y, z - q.z), offset: (a, b, c) => pos(x + a, y + b, z + c), floored: () => pos(Math.floor(x), Math.floor(y), Math.floor(z)) })

test('stock-ahead ends inside the site zone: decide leaves gather and never picks a far leg', async () => {
  const now = Date.now()
  const site = { x: 0, y: 64, z: 0 }
  // The capped trip ends at most SCOUT_RADIUS off the site centre (gather
  // scoutFar): the far edge, on the side away from the centre.
  const c = goal.castleSiteCentre({ site, rot: 0 })
  const bot = { entity: { position: pos(c.x - SCOUT_RADIUS, 64, c.z) }, time: { timeOfDay: 2000 }, spawnPoint: pos(0, 64, 0), health: 20, food: 20, chat() {}, players: {} }
  const items = [{ name: 'oak_log', count: goal.NEED_LOGS, type: 1 }]
  bot.inventory = { items: () => items, emptySlotCount: () => 30, slots: [] }
  const ctx = {
    castle: { site, phase: 'walls' },
    castleWord: { kind: 'planks', left: 40 },
    home: null,
    resources: { items: new Map() },
    step: 'gather',
    stepStatus: 'done',
    goal: { id: 'g', generation: 1, commit: { goalId: 'g', generation: 1, step: 'gather', until: now - 1, unlock: { scout: SCOUT_RADIUS, stock: true } } },
  }
  assert.ok(SCOUT_RADIUS < goal.GOSITE_DIST, 'the trip cap sits inside the return-to-site zone')
  assert.equal(goal.displacedFromCastle(bot, ctx), false, 'no gocastle leg is needed')
  const d = await goal.decide(bot, ctx)
  const step = d && d.action
  // The haul feeds the castle chain at once (craft planks / castlefetch / castle).
  assert.ok(['castle', 'castlefetch', 'craft'].includes(step), `picked ${step}`)
})
