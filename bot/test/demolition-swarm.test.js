'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Vec3 = require('vec3')
const { createTicker, handleChat } = require('../src/index')
const swarm = require('../src/demolition-swarm')
const { createJob, scanBatch } = require('../src/demolition')

function pair(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'))
  const prev = { ...process.env }
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env, prev)
  })
  Object.assign(process.env, { BOT_SWARM_N: '2', BOT_PEER_USERNAME: 'Main', BOT_MEMORY_FILE: path.join(dir, 'bot.json') })
  const blocks = new Map()
  function player(i) {
    const select = () => { process.env.BOT_SWARM_I = String(i) }
    select()
    const lines = []
    const bot = {
      username: i ? 'IdkSwarm1' : 'Main', game: { dimension: 'overworld', minY: 0, height: 66 },
      entity: { position: new Vec3(0, 64, 0) },
      players: { Owner: { entity: { position: new Vec3(0, 64, 0) } } },
      chat: line => lines.push(line), registry: { blocksByName: {}, itemsByName: {} },
      pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
      inventory: { items: () => [], emptySlotCount: () => 36 },
      blockAt: position => blocks.get(String(position)) || { position, name: 'air', boundingBox: 'empty' },
    }
    const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
    const say = (line, from = 'Owner') => { select(); handleChat(bot, ticker, from, line) }
    return { say, bot, lines, ctx: bot._tickerCtx, tick: () => { select(); return ticker.tick() } }
  }
  const main = player(0), helper = player(1)
  main.say('demolish 4')
  const line = main.lines.find(l => l.startsWith('swarm demolish '))
  assert.ok(line && line.length < 230)
  return { main, helper, line, blocks }
}

test('solo keeps full square, surplus helpers get no columns and every x,z is scanned once', t => {
  const { main: { bot } } = pair(t)
  const site = createJob(bot, bot.entity.position, 4)
  assert.equal(swarm.start(bot, {}, site, null).area, site)
  const seen = new Set()
  for (let i = 0; i < 33; i++) {
    const job = swarm.start(bot, {}, site, { i, n: 33 })
    if (i >= 9) { assert.equal(job, null); continue }
    const { columns, next } = scanBatch(bot, job.area)
    assert.equal(next, null)
    for (const c of columns) seen.add([c.x, c.z].join())
    assert.equal(columns.length, 9)
  }
  assert.equal(seen.size, 81)
})

test('only live main relay starts helpers, replacement and stop invalidate prior jobs', async t => {
  const { main, helper, line } = pair(t)
  helper.say(line, 'IdkSwarm2')
  helper.say(line.replace(' 64 ', ' 63 '), 'Main')
  assert.ok(!helper.ctx.demolish)
  helper.say(line, 'Main')
  const old = helper.ctx.demolish
  assert.ok(old)
  helper.say(line, 'Main')
  assert.equal(helper.ctx.demolish, old)
  main.say('demolish 5')
  helper.say(main.lines.filter(l => l.startsWith('swarm demolish ')).at(-1), 'Main')
  helper.say(line, 'Main')
  assert.equal(helper.ctx.demolish.area.radius, 5)
  main.say('stop')
  assert.equal(swarm.current(helper.ctx.demolish), false)
  await helper.tick()
  assert.ok(!helper.ctx.demolish)
  assert.deepEqual(helper.lines, [])
})

test('missing helper prevents digging and yields one incomplete summary', async t => {
  const { main } = pair(t)
  await main.tick()
  assert.equal(main.ctx.demolish.next, 0)
  main.ctx.demolish.team.since -= 31000
  await main.tick()
  assert.match(main.lines.at(-1), /incomplete-missing-helper/)
  assert.ok(!main.ctx.demolish)
})

test('simultaneous full inventories serialize access to the same external storage', async t => {
  const { main, helper, line } = pair(t)
  helper.say(line, 'Main')
  await helper.tick()
  await main.tick()
  const a = main.ctx.demolish, b = helper.ctx.demolish
  assert.deepEqual(a.team.site, b.team.site)
  const full = new Vec3(5, 64, 0)
  const storage = [full]
  let placed = 0, opened = 0
  for (const { bot } of [main, helper]) {
    const item = { type: 1, name: 'stone', count: 10, stackSize: 64 }
    bot.entity.position = new Vec3(5, 64, 1)
    bot.inventory = { items: () => [item, { type: 2, name: 'chest', count: 1 }], emptySlotCount: () => 1 }
    bot.registry.blocksByName.chest = { id: 2 }
    bot.findBlocks = () => storage
    bot.blockAt = p => ({ position: p, name: storage.some(q => q.equals(p)) ? 'chest' : p.y === 63 ? 'stone' : 'air',
      boundingBox: p.y === 63 ? 'block' : 'empty' })
    bot.equip = async i => { bot.heldItem = i }
    bot.placeBlock = async (block, face) => { placed++; storage.push(block.position.plus(face)) }
    bot.openChest = async block => {
      opened++
      return { slots: [block.position.equals(full) ? { type: 1, count: 64 } : null], inventoryStart: 1,
        close() {}, deposit(type, meta, count) { item.count -= count } }
    }
  }
  const run = require('../src/behaviours/demolish').tick
  const held = swarm.tick(main.bot, main.ctx, run)
  assert.ok(a.lock)
  await swarm.tick(helper.bot, helper.ctx, run)
  assert.equal(b.deposited, 0)
  await held
  await swarm.tick(helper.bot, helper.ctx, run)
  assert.equal(placed, 1)
  assert.ok(opened >= 3)
  assert.equal(a.deposited + b.deposited, 20)
})

test('a seam double chest has one opener at a time, two disjoint digs, one verified summary', async t => {
  const { main, helper, line, blocks } = pair(t)
  helper.say(line, 'Main')
  const digs = []
  let opens = 0
  for (const [i, player] of [main, helper].entries()) {
    const position = new Vec3(i, 64, 0)
    blocks.set(String(position), { position, name: 'chest', getProperties: () => ({ type: i ? 'right' : 'left' }) })
    player.bot.openChest = async () => {
      opens++
      const size = blocks.size * 27
      return { inventoryStart: size, slots: Array(size).fill(null), close() {} }
    }
    player.bot.dig = async b => {
      digs.push([i, b.position.x])
      blocks.delete(String(b.position))
      for (const other of blocks.values()) other.getProperties = () => ({ type: 'single' })
    }
  }
  for (let n = 0; n < 25 && main.ctx.demolish; n++) {
    await helper.tick()
    await main.tick()
    for (const p of [main, helper]) if (p.ctx.demolish) p.ctx.demolish.settle = 0
  }
  assert.equal(opens, 2)
  assert.deepEqual(digs.sort(), [[0, 0], [1, 1]])
  assert.deepEqual(helper.lines, [])
  assert.equal(main.lines.filter(l => l.startsWith('demolition done: 2 removed')).length, 1)
})
