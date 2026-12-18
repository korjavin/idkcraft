'use strict'
// idkcraft-yurx: the bot stands inside a 5x5x4 plank house under a tree
// (leaves 7..11 above its feet) and is told demolish 6. A fake pathfinder
// walks the open floor, gives noPath for what it cannot reach, and towers
// with scaffold only on a build approach (goal.build), like Baritone/v1.
const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { createJob } = require('../src/demolition')
const { start, tick } = require('../src/behaviours/demolish')

function world() {
  const blocks = new Map()
  const put = (x, y, z, name) => blocks.set(String(new Vec3(x, y, z)), { position: new Vec3(x, y, z), name, boundingBox: 'block' })
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    put(x, 4, z, 'oak_planks')
    if (Math.abs(x) === 2 || Math.abs(z) === 2) for (let y = 1; y <= 3; y++) put(x, y, z, 'oak_planks')
  }
  for (let y = 5; y <= 7; y++) put(0, y, 0, 'oak_log')
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = 8; y <= 12; y++) put(x, y, z, 'oak_leaves')
  return { blocks, put, house: blocks.size }
}

function botIn({ blocks }, ctx) {
  const listeners = []
  const items = [{ name: 'dirt', type: 1, count: 64, stackSize: 64 }]
  const blockAt = p => blocks.get(String(p)) || { position: p, name: p.y ? 'air' : 'stone', boundingBox: p.y ? 'empty' : 'block' }
  const bot = {
    game: { dimension: 'overworld', minY: 0, height: 40 },
    entity: { position: new Vec3(0.5, 1, 0.5) },
    inventory: { items: () => items.filter(i => i.count), emptySlotCount: () => 30 },
    pathfinder: { movements: { canDig: true, scafoldingBlocks: [1] }, setGoal(g) { this.goal = g }, isMoving: () => false },
    on: (event, fn) => event === 'blockUpdate' && listeners.push(fn),
    blockAt,
    dug: [],
    async dig(b) { this.dug.push(b.position); blocks.delete(String(b.position)) },
    async equip(i) { this.heldItem = i },
  }
  const open = p => blockAt(p).boundingBox === 'empty'
  const stand = p => open(p) && open(p.offset(0, 1, 0)) && !open(p.offset(0, -1, 0))
  const fits = (g, p) => g.rangeSq === undefined ? p.equals(new Vec3(g.x, g.y, g.z))
    : p.distanceSquared(new Vec3(g.x, g.y, g.z)) <= g.rangeSq
  // One step of the fake body after a tick: walk, tower, or noPath; then fall.
  bot.step = () => {
    const g = bot.pathfinder.goal
    if (g) {
      const seen = new Set(), floor = []
      const todo = [bot.entity.position.floored()]
      while (todo.length) {
        const p = todo.pop()
        if (seen.has(String(p)) || Math.abs(p.x) > 9 || Math.abs(p.z) > 9 || !stand(p)) continue
        seen.add(String(p)); floor.push(p)
        for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) todo.push(p.offset(x, 0, z))
      }
      let to = floor.find(p => fits(g, p)), pillar = []
      if (!to && g.build) {
        for (const p of floor) {
          const up = []
          for (let q = p; open(q.offset(0, 2, 0)) && up.length < 12; q = q.offset(0, 1, 0)) {
            up.push(q)
            if (fits(g, q.offset(0, 1, 0)) && (!to || up.length < pillar.length)) { to = q.offset(0, 1, 0); pillar = [...up] }
          }
        }
      }
      if (!to) ctx.lastPathStatus = 'noPath'
      else {
        for (const q of pillar) {
          bot.entity.position = q.offset(0.5, 1, 0.5)
          blocks.set(String(q), { position: q, name: 'dirt', boundingBox: 'block' })
          items[0].count--
          for (const fn of listeners) fn({ position: q, name: 'air', boundingBox: 'empty' }, blocks.get(String(q)))
        }
        bot.entity.position = to.offset(0.5, 0, 0.5)
        ctx.lastPathStatus = 'success'
      }
    }
    while (open(bot.entity.position.floored().offset(0, -1, 0))) bot.entity.position = bot.entity.position.offset(0, -1, 0)
  }
  return bot
}

test('demolish 6 inside a house under a tree: digs at once, towers for the canopy, leaves no scaffold', async () => {
  const w = world()
  const ctx = {}
  const bot = botIn(w, ctx)
  ctx.demolish = start(bot, createJob(bot, bot.entity.position, 6))
  let result, first = null
  for (let n = 1; n <= 600 && !result; n++) {
    ctx.demolish.settle = 0
    result = await tick(bot, ctx)
    if (first === null && bot.dug.length) first = n
    bot.step()
  }
  assert.ok(result, 'the job finishes')
  assert.ok(first <= 3, 'first dig on tick ' + first)
  assert.equal(result.reason, 'done')
  assert.equal(result.removed, w.house)
  assert.equal(result.left, 0)
  assert.deepEqual([...w.blocks.values()].map(b => b.name), [], 'no house, tree or scaffold left')
  assert.ok(bot.dug.some(p => p.y === 12), 'the canopy top came down')
})

test('a leaf nobody can stand under is left fast, not after 30 s per block', async () => {
  const w = world()
  const ctx = {}
  const bot = botIn(w, ctx)
  bot.inventory.items = () => [] // no scaffold: the canopy stays out of reach
  ctx.demolish = start(bot, createJob(bot, bot.entity.position, 6))
  const t0 = Date.now()
  let result
  for (let n = 1; n <= 1000 && !result; n++) {
    ctx.demolish.settle = 0
    result = await tick(bot, ctx)
    bot.step()
  }
  assert.ok(Date.now() - t0 < 5000)
  assert.equal(result.reason, 'partial')
  assert.ok(result.removed > 0 && result.left > 0)
  assert.ok(![...w.blocks.values()].some(b => b.name === 'oak_planks' && b.position.y < 4), 'every wall is down')
})
