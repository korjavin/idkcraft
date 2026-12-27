'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Vec3 = require('vec3')
const food = require('../src/behaviours/food-recovery')
const bring = require('../src/behaviours/bring')
const stockpile = require('../src/behaviours/stockpile')
const { eatReflex } = require('../src/reflexes')
const { worldKey, worldDimensionKey } = require('../src/memory-location')
const { REMEMBERED_DRY_MS } = require('../src/cheststock')
const { REFRESH_MS } = require('../src/food-chest-stock')

const pos = x => new Vec3(x, 64, 0)
const key = p => `${p.x},${p.y},${p.z}`
const ticked = () => new Promise(resolve => setImmediate(resolve))

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'food-stock-'))
  const prior = { BOT_BODY: process.env.BOT_BODY, BOT_MEMORY_FILE: process.env.BOT_MEMORY_FILE }
  process.env.BOT_BODY = 'baritone'
  t.after(() => {
    for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let time = 2000000
  t.mock.method(Date, 'now', () => time)
  const advance = ms => { time += ms }
  const file = owner => path.join(dir, `${owner}.json`)
  const activate = owner => { process.env.BOT_MEMORY_FILE = file(owner) }
  const terrain = new Map(), contents = new Map(), opens = []
  const counts = (p, items) => {
    terrain.set(key(p), 'chest')
    contents.set(key(p), items)
  }
  const client = (name, health = 11, hunger = 9) => {
    const inventory = []
    const bot = {
      username: name, spawnPoint: pos(0), game: { dimension: 'overworld' },
      entity: { position: pos(0) }, health, food: hunger, entities: {},
      inventory: { items: () => inventory },
      pathfinder: { goal: null, isMoving: () => false, setGoal(goal) { this.goal = goal } },
      blockAt(p) { const n = terrain.get(key(p)); return n ? { name: n, position: p } : null },
      async openChest(b) {
        opens.push([name, key(b.position)])
        const items = contents.get(key(b.position))
        if (items === 'error') throw Error('window did not open')
        return {
          containerItems() { return Array.isArray(items) ? items.filter(i => i.count > 0) : items },
          async close() {},
          async withdraw(type, _metadata, n) {
            const s = items.find(i => i.type === type)
            assert.ok(s && s.count >= n)
            s.count -= n
            inventory.push({ name: s.name, count: n })
          },
        }
      },
      async consume() { assert.equal(inventory[0].name, 'bread'); inventory[0].count--; this.food += 5 },
    }
    const ctx = { step: 'foodRecovery', work: true, chests: [] }
    return { bot, ctx, inventory }
  }
  const legacy = (owner, bot, chests, scoped = true) => {
    const rows = scoped ? chests.map(p => ({ ...p, foodScope: worldDimensionKey(bot) })) : chests
    fs.writeFileSync(file(owner), JSON.stringify({ v: 1, world: worldKey(bot), chests: rows }))
  }
  return { file, client, activate, advance, terrain, counts, opens, legacy }
}

it('an actual peer read redirects one food walk and lets two readers eat without reopening the dry chest', async t => {
  const { client, activate, advance, counts, opens, legacy } = fixture(t)
  const dry = pos(4), pantry = pos(13), home = pos(1)
  const scout = client('Scout'), reader = client('Reader'), second = client('Second')
  counts(dry, [{ name: 'dirt', count: 32, type: 1 }])
  counts(pantry, [{ name: 'bread', count: 18, type: 2 }])
  counts(home, [])
  // Both are plain sightings to the reader when the first walk starts.
  legacy('Scout', scout.bot, [dry, pantry])
  activate('Reader')
  food.run(reader.bot, reader.ctx)
  assert.equal(key(reader.ctx.foodChestGoal), key(dry))
  reader.bot.pathfinder.isMoving = () => true

  activate('Scout')
  assert.equal((await stockpile.withChest(scout.bot, scout.ctx, w => w.containerItems(), dry)).status, 'ok')
  advance(2501)
  assert.equal((await stockpile.withChest(scout.bot, scout.ctx, w => w.containerItems(), pantry)).status, 'ok')
  advance(REFRESH_MS - 2500)
  second.ctx.home = { chest: home }
  second.ctx.chests = [{ ...pantry }]
  for (const [name, actor] of [['Reader', reader], ['Second', second]]) {
    activate(name)
    actor.bot.pathfinder.isMoving = () => false
    assert.equal(key(food.normalFoodChest(actor.bot, actor.ctx).pos), key(pantry))
    food.run(actor.bot, actor.ctx)
    assert.equal(key(actor.ctx.foodChestGoal), key(pantry))
    actor.bot.entity.position = pantry.offset(-1, 0, 0)
    food.run(actor.bot, actor.ctx)
    await ticked()
    assert.equal(actor.inventory[0].name, 'bread')
    assert.equal(eatReflex(actor.bot, actor.ctx, {}), true)
    await ticked()
    assert.equal(actor.bot.food, 14)
  }
  assert.deepEqual(opens, [['Scout', key(dry)], ['Scout', key(pantry)], ['Reader', key(pantry)], ['Second', key(pantry)]])
  const readdir = t.mock.method(fs, 'readdirSync')
  for (let i = 0; i < 12; i++) food.normalFoodChest(second.bot, second.ctx)
  assert.equal(readdir.mock.callCount(), 0, 'unchanged tick reuses both cached sources')
})

it('partial wheat does not pin survival recovery to wheat at the next chest', async t => {
  const { client, activate, advance, counts, opens } = fixture(t)
  const wheat = pos(3), pantry = pos(7), unchecked = pos(10)
  const { bot, ctx, inventory } = client('Reader')
  activate('Reader')
  counts(wheat, [{ name: 'wheat', count: 2, type: 1 }])
  counts(pantry, [{ name: 'bread', count: 20, type: 2 }])
  counts(unchecked, [])
  ctx.chests = [{ ...wheat }, { ...pantry }, { ...unchecked }]
  // The earlier walk failed, but the next chest is in reach with line of
  // sight once the bot visits the wheat chest.
  ctx.foodChestRoutes = [{ ...pantry, foodNoPathAt: Date.now() - 10 }]
  bot.canSeeBlock = () => true
  ctx.stepStatus = 'running'
  food.run(bot, ctx)
  assert.equal(key(bot.pathfinder.goal), key(wheat))
  bot.entity.position = wheat
  food.run(bot, ctx)
  await ticked()
  assert.deepEqual(inventory.map(({ name, count }) => [name, count]), [['wheat', 2]])

  for (let i = 0; i < 12 && ctx.stepStatus === 'running'; i++) {
    advance(1000)
    food.run(bot, ctx)
    await ticked()
  }
  assert.deepEqual(opens, [['Reader', key(wheat)], ['Reader', key(pantry)]])
  assert.deepEqual(inventory.map(({ name, count }) => [name, count]), [['wheat', 2], ['bread', food.HUNGRY_WANT]])
  assert.equal(ctx.stepStatus, 'done')
})

it('newest inspected stock beats sightings and defaults, but never overrides the reader’s own failed route', async t => {
  const { file, client, activate, advance, counts, terrain, legacy } = fixture(t)
  const dry = pos(3), pantry = pos(9), replacement = pos(14), bad = pos(16)
  const actor = client('Actor')
  for (const p of [dry, pantry, replacement, bad]) counts(p, [])
  terrain.set(key(bad), 'air')
  const now = Date.now()
  legacy('A-old', actor.bot, [{ ...dry, at: now - 20, contents: { bread: 2 } }, pantry])
  legacy('B-new', actor.bot, [{ ...dry, at: now - 5, contents: { rotten_flesh: 3 } },
    { ...pantry, at: now - 5, contents: { bread: 5 } }, { ...replacement, at: now + 50, contents: {} },
    { ...bad, at: now - 5, contents: { bread: 12 } }])
  legacy('Z-new-sighting', actor.bot, [{ ...dry, at: now, contents: [] }, pantry])
  legacy('World-only', actor.bot, [{ ...dry, at: now, contents: { bread: 50 } }], false)
  fs.writeFileSync(`${file('another-dimension')}.food-stock`, JSON.stringify({ v: 1, world: 'another-world', reads: [
    { ...dry, at: now, contents: { bread: 50 } },
  ] }))
  activate('Actor')
  actor.ctx.home = { chest: dry }
  actor.ctx.chests = [{ ...dry }, { ...pantry, at: now - 10, contents: {} }, bad]
  assert.equal(key(food.normalFoodChest(actor.bot, actor.ctx).pos), key(pantry))
  assert.equal(key(bring.pickChest(actor.bot, actor.ctx, { wants: n => n === 'bread' }).pos), key(dry), 'ordinary bring retains its own ordering')
  actor.ctx.foodChestRoutes = [{ ...pantry, foodNoPathAt: now - 10 }]
  assert.equal(key(food.normalFoodChest(actor.bot, actor.ctx).pos), key(replacement),
    'a peer cannot lift this body’s route failure, and a future read leaves the unknown chest probeable')
  actor.ctx.foodChestRoutes = []

  // A real restock clears a previously tried source without opening an
  // unrelated route stamp or waiting for the ordinary 45s memory refresh.
  advance(REFRESH_MS + 1)
  const scout = client('Scout')
  counts(dry, [{ name: 'bread', count: 20, type: 1 }])
  activate('Scout')
  await stockpile.withChest(scout.bot, scout.ctx, w => w.containerItems(), dry)
  activate('Actor')
  actor.ctx.foodRecoveryChestSeen = [key(dry)]
  actor.ctx.foodChestDryUntil = now + REMEMBERED_DRY_MS
  assert.equal(food.available(actor.bot, actor.ctx, { time: 'day', health: actor.bot.health }), true)
  food.run(actor.bot, actor.ctx)
  assert.equal(key(actor.ctx.foodChestGoal), key(dry))

  assert.equal(JSON.parse(fs.readFileSync(`${file('Scout')}.food-stock`, 'utf8')).world, worldDimensionKey(actor.bot))
  const cold = client('Cold')
  activate('Cold')
  terrain.delete(key(dry))
  assert.equal(key(food.normalFoodChest(cold.bot, cold.ctx).pos), key(dry), 'an unloaded mirror is unknown, with no evidence to overturn a valid read')
  terrain.set(key(dry), 'chest')
  advance(REMEMBERED_DRY_MS)
  const reloaded = client('Reloaded')
  activate('Reloaded')
  reloaded.ctx.chests = [{ ...dry }, { ...bad }]
  assert.equal(key(food.normalFoodChest(reloaded.bot, reloaded.ctx).pos), key(dry), 'expired stock permits a new probe, loaded air does not')
})

it('failed windows and missing mirrors do not publish dry stock or stamp a peer route', async t => {
  const { file, client, activate, advance, counts, terrain, legacy, opens } = fixture(t)
  const p = pos(4), owner = client('Scout'), reader = client('Reader')
  counts(p, null)
  legacy('Scout', owner.bot, [p])
  activate('Scout')
  assert.equal((await stockpile.withdrawEdible(owner.bot, owner.ctx, 1, p, () => true)).outcome, 'unknown')
  counts(p, 'error')
  assert.equal((await stockpile.withdrawEdible(owner.bot, owner.ctx, 1, p, () => true)).outcome, 'error')
  terrain.delete(key(p))
  assert.equal((await stockpile.withdrawEdible(owner.bot, owner.ctx, 1, p, () => true)).outcome, 'unknown')
  assert.equal(fs.existsSync(`${file('Scout')}.food-stock`), false)
  activate('Reader')
  food.run(reader.bot, reader.ctx)
  assert.equal(key(reader.ctx.foodChestGoal), key(p), 'still legitimately probeable')
  activate('Scout')
  counts(p, [])
  await stockpile.withChest(owner.bot, owner.ctx, w => w.containerItems(), p)
  activate('Reader')
  advance(REFRESH_MS + 1)
  reader.bot.pathfinder.isMoving = () => true
  food.run(reader.bot, reader.ctx)
  assert.equal(reader.bot.pathfinder.goal, null, 'owned movement stops without a new target')
  assert.equal(reader.ctx.foodChestRoutes, undefined, 'this was not a route failure')
  food.run(reader.bot, reader.ctx)
  assert.equal(reader.ctx.foodRecovery.phase, 'hunt')
  assert.equal(opens.some(([actor]) => actor === 'Reader'), false)
})

it('a batched last observation becomes visible and each actor applies its own emergency predicate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { file, client, activate, advance, counts } = fixture(t)
  const dry = pos(3), reserve = pos(9)
  const scout = client('Scout'), hungry = client('Hungry'), desperate = client('Desperate', 5, 1)
  counts(dry, [])
  counts(reserve, [{ name: 'rotten_flesh', count: 8, type: 1 }])
  activate('Scout')
  await stockpile.withChest(scout.bot, scout.ctx, w => w.containerItems(), dry)
  advance(100)
  await stockpile.withChest(scout.bot, scout.ctx, w => w.containerItems(), reserve)
  const saved = () => JSON.parse(fs.readFileSync(`${file('Scout')}.food-stock`, 'utf8')).reads
  assert.equal(saved().length, 1, 'no second immediate write')
  advance(2400)
  t.mock.timers.tick(2400)
  assert.equal(saved().length, 2, 'the trailing read is written without a third window')

  activate('Hungry')
  assert.equal(food.available(hungry.bot, hungry.ctx, { time: 'day', health: 11 }), false)
  activate('Desperate')
  assert.equal(food.available(desperate.bot, desperate.ctx, { time: 'day', health: 5 }), true)
  food.run(desperate.bot, desperate.ctx)
  assert.equal(key(desperate.ctx.foodChestGoal), key(reserve))
})

it('an actually opened dry chest can be probed once the recovery dry epoch expires', async t => {
  const { client, activate, advance, counts, opens } = fixture(t)
  const p = pos(3), actor = client('Reader', 5, 1)
  const { bot, ctx } = actor
  counts(p, [])
  ctx.chests = [{ ...p }]
  activate('Reader')
  food.run(bot, ctx)
  food.run(bot, ctx)
  await ticked()
  food.run(bot, ctx)
  assert.equal(ctx.foodRecovery.phase, 'hunt')
  assert.deepEqual(ctx.foodRecoveryChestSeen, [key(p)])
  food.invalidate(ctx)
  const facts = { time: 'day', health: 5 }
  advance(REMEMBERED_DRY_MS - 1)
  assert.equal(food.available(bot, ctx, facts), false)
  advance(1)
  assert.equal(food.available(bot, ctx, facts), false, 'food-dry mark outlives the read (h0lo.26)')
  advance(require('../src/behaviours/stockpile').FOOD_DRY_MS - REMEMBERED_DRY_MS)
  assert.equal(food.available(bot, ctx, facts), true)
  food.run(bot, ctx)
  food.run(bot, ctx)
  await ticked()
  assert.deepEqual(opens, [['Reader', key(p)], ['Reader', key(p)]])
})

it('a hungry detour keeps an eligible walk and defers blind deep probes', t => {
  const { client, activate, counts, legacy } = fixture(t)
  const { bot, ctx } = client('Reader')
  const near = pos(4), current = pos(12), cave = new Vec3(1, 45, 0)
  for (const p of [near, current, cave]) counts(p, [])
  legacy('Scout', bot, [near, current, cave])
  activate('Reader')
  ctx.lastGoalKey = 'bring-chest:' + key(current)
  const order = food.chestState(ctx, 1, bot)
  assert.equal(key(bring.pickChest(bot, ctx, order).pos), key(current))
  order.chestSeen = [key(current)]
  ctx.lastGoalKey = 'bring-chest:' + key(cave)
  assert.equal(key(bring.pickChest(bot, ctx, order).pos), key(near))
  order.chestSeen.push(key(near))
  assert.equal(key(bring.pickChest(bot, ctx, order).pos), key(cave))
})

it('food recovery skips a covered peer chest until the lid clears', t => {
  const { client, activate, counts, legacy } = fixture(t)
  const { bot, ctx } = client('Reader')
  const near = pos(4), far = pos(8)
  for (const p of [near, far]) counts(p, [])
  legacy('Scout', bot, [near, far])
  activate('Reader')
  const read = bot.blockAt
  bot.blockAt = p => key(p) === key(near.offset(0, 1, 0))
    ? { name: 'stone', transparent: false, shapes: [[0, 0, 0, 1, 1, 1]] } : read(p)
  const order = food.chestState(ctx, 1, bot)
  assert.equal(key(bring.pickChest(bot, ctx, order).pos), key(far))
  bot.blockAt = read
  assert.equal(key(bring.pickChest(bot, ctx, order).pos), key(near))
})
