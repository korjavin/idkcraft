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

function pair(t, solo = false, setup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'))
  const prev = { ...process.env }
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env, prev)
  })
  Object.assign(process.env, { BOT_SWARM_N: solo ? '' : '2', BOT_PEER_USERNAME: 'Main', BOT_MEMORY_FILE: path.join(dir, 'bot.json') })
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
  setup?.(main, helper, blocks)
  main.say('demolish 4')
  const line = main.lines.find(l => l.startsWith('swarm demolish '))
  if (!solo) assert.ok(line && line.length < 230)
  return { main, helper, line, blocks }
}

// gq49: bot2..bot5 as compose runs them (*v2env: BOT_SWARM_I=-1, BOT_FLEET).
function fleetOf(t, online) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'))
  const prev = { ...process.env }
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env, prev)
  })
  const names = ['B2', 'B3', 'B4', 'B5']
  Object.assign(process.env, { BOT_BODY: 'baritone', BOT_FLEET: names.join(','), BOT_SWARM_I: '-1', BOT_SWARM_N: '',
    BOT_PEER_USERNAME: 'IdkBot', BOT_MEMORY_FILE: path.join(dir, 'bot.json') })
  const players = { Owner: { entity: { position: new Vec3(0, 64, 0) } } }
  for (const n of online) players[n] = { entity: { position: new Vec3(1, 64, 1) } }
  return online.map(name => {
    const lines = []
    const bot = {
      username: name, game: { dimension: 'overworld', minY: 0, height: 66 },
      entity: { position: new Vec3(0, 64, 0) }, players,
      chat: line => lines.push(line), registry: { blocksByName: {}, itemsByName: {} },
      pathfinder: { setGoal(goal) { this.goal = goal }, isMoving: () => false },
      inventory: { items: () => [], emptySlotCount: () => 36 },
      blockAt: position => ({ position, name: 'air', boundingBox: 'empty' }),
    }
    const ticker = createTicker({ bot, brain: { decide: async () => ({ action: 'follow', source: 'stub' }) } })
    const select = () => { process.env.BOT_USERNAME = name }
    return { name, bot, lines, ctx: bot._tickerCtx,
      say: (line, from = 'Owner') => { select(); handleChat(bot, ticker, from, line) },
      tick: () => { select(); return ticker.tick() } }
  })
}

for (const online of [['B2', 'B3', 'B4', 'B5'], ['B3', 'B4', 'B5']]) test(`v2 fleet ${online.join(',')}: one demolish order = one strip per online bot, disjoint`, async t => {
  const fleet = fleetOf(t, online)
  for (const b of fleet) b.say('demolish 8')
  const [leader, ...helpers] = fleet
  const relay = leader.lines.filter(l => l.startsWith('swarm demolish '))
  assert.equal(relay.length, 1)
  assert.ok(relay[0].length < 230)
  for (const h of helpers) {
    assert.deepEqual(h.lines, [])
    assert.ok(!h.ctx.demolish)
    h.say(relay[0], 'B5') // only the leader's relay counts
    assert.ok(!h.ctx.demolish)
  }
  for (const h of helpers) h.say(relay[0], leader.name)
  const cols = fleet.flatMap(b => {
    const { minX, maxX } = b.ctx.demolish.area
    return Array.from({ length: maxX - minX + 1 }, (_, k) => minX + k)
  })
  assert.equal(cols.length, 17)
  assert.equal(new Set(cols).size, 17)
  for (let n = 0; n < 40 && leader.ctx.demolish; n++) {
    for (const b of fleet) {
      if (b.ctx.demolish) b.ctx.demolish.settle = 0
      await b.tick()
    }
  }
  assert.ok(!leader.ctx.demolish)
  assert.match(leader.lines.at(-1), /^demolition done: 0 removed/)
  for (const h of helpers) await h.tick()
  for (const h of helpers) {
    assert.ok(!h.lines.some(l => /demoli/.test(l))) // silent; back to its own work
    assert.ok(!h.ctx.demolish && !h.ctx.paused)
  }
})

// yurx: a helper that goes silent (fight, night) mid-order costs its strip
// nobody's work: the others go on and the leader digs the silent strip.
test('v2 fleet: a helper silent for 40 s stops nobody; the leader digs its strip', async t => {
  const fleet = fleetOf(t, ['B2', 'B3', 'B4', 'B5'])
  const blocks = new Map()
  for (let x = -8; x <= 8; x++) {
    const position = new Vec3(x, 64, 0)
    blocks.set(String(position), { position, name: 'stone', boundingBox: 'block' })
  }
  const air = position => ({ position, name: 'air', boundingBox: 'empty' })
  const digs = {}
  for (const [k, b] of fleet.entries()) {
    b.bot.entity.position = new Vec3([-6, -1, 3, 7][k] + 0.5, 64, 1.5)
    b.bot.blockAt = p => blocks.get(String(p)) || (p.y < 64 ? { position: p, name: 'stone', boundingBox: 'block' } : air(p))
    b.bot.dig = async block => { blocks.delete(String(block.position)); digs[b.name] = (digs[b.name] || 0) + 1 }
  }
  for (const b of fleet) b.say('demolish 8')
  const [leader, b3, b4, b5] = fleet
  const relay = leader.lines.find(l => l.startsWith('swarm demolish '))
  for (const h of [b3, b4, b5]) h.say(relay, leader.name)
  for (const b of fleet) await b.tick()
  const beat = b5.ctx.demolish.team.base + '.3'
  const entry = JSON.parse(fs.readFileSync(beat, 'utf8'))
  fs.writeFileSync(beat, JSON.stringify({ ...entry, at: Date.now() - 40000 })) // B5 silent since
  leader.ctx.demolish.team.since -= 40000 // the order is that old too
  for (let n = 0; n < 80 && leader.ctx.demolish; n++) {
    for (const b of [leader, b3, b4]) {
      if (b.ctx.demolish) b.ctx.demolish.settle = 0
      await b.tick()
    }
    const g = leader.bot.pathfinder.goal
    if (g) leader.bot.entity.position = new Vec3(g.x + 0.5, 64, 1.5) // the walk arrives
  }
  assert.ok(!leader.ctx.demolish)
  assert.ok(digs.B3 > 0 && digs.B4 > 0)
  assert.equal(digs.B5, undefined)
  assert.equal(blocks.size, 0)
  assert.match(leader.lines.at(-1), /^demolition done: 17 removed/)
})

// 4fup: a helper whose strip ended goes back to its work at once (no idling
// under demolish); a failed strip is the leader's like a silent one.
test('v2 fleet: ended helpers are released, a failed strip goes to the leader', async t => {
  const fleet = fleetOf(t, ['B2', 'B3', 'B4', 'B5'])
  const blocks = new Map()
  for (let x = -8; x <= 8; x++) {
    const position = new Vec3(x, 64, 0)
    blocks.set(String(position), { position, name: 'stone', boundingBox: 'block' })
  }
  const air = position => ({ position, name: 'air', boundingBox: 'empty' })
  const digs = {}
  for (const [k, b] of fleet.entries()) {
    b.bot.entity.position = new Vec3([-6, -1, 3, 7][k] + 0.5, 64, 1.5)
    b.bot.blockAt = p => blocks.get(String(p)) || (p.y < 64 ? { position: p, name: 'stone', boundingBox: 'block' } : air(p))
    b.bot.dig = async block => { blocks.delete(String(block.position)); digs[b.name] = (digs[b.name] || 0) + 1 }
  }
  for (const b of fleet) b.say('demolish 8')
  const [leader, b3, b4, b5] = fleet
  const relay = leader.lines.find(l => l.startsWith('swarm demolish '))
  for (const h of [b3, b4, b5]) h.say(relay, leader.name)
  b3.bot.game.dimension = 'the_nether' // B3's strip ends failed on its first tick
  let released = false
  for (let n = 0; n < 80 && leader.ctx.demolish; n++) {
    for (const b of fleet) {
      if (b.ctx.demolish) b.ctx.demolish.settle = 0
      await b.tick()
    }
    if (leader.ctx.demolish && !b4.ctx.demolish && !b5.ctx.demolish) released = true
    const g = leader.bot.pathfinder.goal
    if (g) leader.bot.entity.position = new Vec3(g.x + 0.5, 64, 1.5) // the walk arrives
  }
  assert.ok(released) // B4 and B5 left while the leader still worked
  assert.ok(!leader.ctx.demolish)
  assert.ok(fleet.slice(1).every(h => !h.ctx.demolish && !h.ctx.paused))
  assert.equal(digs.B3, undefined)
  assert.ok(digs.B2 >= 9 && digs.B4 > 0 && digs.B5 > 0) // B2 dug its own strip and B3's
  assert.equal(blocks.size, 0)
  assert.match(leader.lines.at(-1), /^demolition done: 17 removed/)
})

test('v2 fleet: a member far from the site still gets its strip', t => {
  const fleet = fleetOf(t, ['B2', 'B3', 'B4', 'B5'])
  delete fleet[0].bot.players.B5.entity // shared tab list: B5 is online but far away
  for (const b of fleet) b.say('demolish 8')
  const relay = fleet[0].lines.find(l => l.startsWith('swarm demolish '))
  assert.ok(relay.endsWith(' 4 B2,B3,B4,B5'))
  for (const b of fleet.slice(1)) b.say(relay, 'B2')
  assert.ok(fleet.every(b => b.ctx.demolish))
})

test('v2 fleet: an addressed demolish order is that bot alone, over the whole square', t => {
  const fleet = fleetOf(t, ['B2', 'B3', 'B4', 'B5'])
  for (const b of fleet) b.say('B3: demolish 8')
  const [b2, b3, ...rest] = fleet
  assert.match(b3.lines.join('\n'), /^demolishing radius 8/)
  assert.ok(!b3.lines.some(l => l.startsWith('swarm demolish ')))
  assert.equal(b3.ctx.demolish.area.maxX - b3.ctx.demolish.area.minX, 16)
  for (const b of [b2, ...rest]) assert.ok(!b.ctx.demolish && !b.lines.length)
})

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

// yurx: a helper that never comes (or goes silent) holds the start only for
// the grace; then the leader digs its own strip and takes the helper's.
test('missing helper holds the start, then the leader digs its strip too', async t => {
  const { main, blocks } = pair(t)
  const stone = new Vec3(3, 64, 0) // the helper's strip (x 1..4)
  blocks.set(String(stone), { position: stone, name: 'stone', boundingBox: 'block' })
  main.bot.dig = async b => { blocks.delete(String(b.position)) }
  await main.tick()
  assert.equal(main.ctx.demolish.next, 0)
  assert.ok(blocks.has(String(stone)))
  main.ctx.demolish.team.since -= 31000
  for (let n = 0; n < 30 && main.ctx.demolish; n++) {
    main.ctx.demolish.settle = 0
    await main.tick()
  }
  assert.ok(!main.ctx.demolish)
  assert.ok(!blocks.has(String(stone)))
  assert.match(main.lines.at(-1), /^demolition done: 1 removed/)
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
    const chest = { type: 2, name: 'chest', count: 1 }
    bot.inventory = { items: () => [item, chest].filter(i => i.count), emptySlotCount: () => 1 }
    bot.registry.blocksByName.chest = { id: 2 }
    bot.findBlocks = () => storage
    bot.blockAt = p => ({ position: p, name: storage.some(q => q.equals(p)) ? 'chest' : p.y === 63 ? 'stone' : 'air',
      boundingBox: p.y === 63 ? 'block' : 'empty' })
    bot.equip = async i => { bot.heldItem = i }
    bot.placeBlock = async (block, face) => { placed++; bot.heldItem.count--; storage.push(block.position.plus(face)) }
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

for (const solo of [true, false]) test('ruined castle via chat with overflow and trench: ' + (solo ? 'solo' : 'swarm'), async t => {
  const full = new Vec3(5, 64, 0)
  const source = new Vec3(3, 64, 0)
  const outside = new Vec3(-5, 64, 0)
  const item = (name, count = 1) => ({ name, count, type: ['chest', 'diamond', 'stone_bricks', 'scaffolding'].indexOf(name), stackSize: 64 })
  const cargo = [item('diamond', 13), ...Array(26).fill(null)]
  const storage = new Map([[full, Array.from({ length: 27 }, () => item('diamond', 64))]])
  const { main, helper, line, blocks } = pair(t, solo, (main, helper, blocks) => {
    function put(position, name) {
      blocks.set(String(position), { position, name, boundingBox: 'block' })
    }
    put(source, 'chest')
    put(full, 'chest')
    put(outside, 'glass')
    put(new Vec3(-1, 64, 0), 'stone_bricks')
    put(new Vec3(-1, 65, 0), 'scaffolding')
    for (const { bot } of [main, helper]) {
      const pack = [item('chest')]
      bot.inventory.items = () => pack.filter(i => i.count)
      bot.registry.blocksByName.chest = { id: 1 }
      bot.findBlocks = () => [source, ...storage.keys()]
      bot.entities = {}
      const lookup = bot.blockAt
      bot.blockAt = p => p.y === 63 && p.z !== 3 ? { position: p, name: 'dirt', boundingBox: 'block' } : lookup(p)
      bot.equip = async i => { bot.heldItem = i }
      bot.placeBlock = async (block, face) => {
        const p = block.position.plus(face)
        bot.heldItem.count--
        put(p, 'chest')
        storage.set(p, Array(27).fill(null))
      }
      bot.openChest = async ({ position }) => {
        const slots = position.equals(source) ? cargo : storage.get(position)
        return { slots, inventoryStart: 27, close() {},
          withdraw() { pack.push(slots[0]); slots[0] = null },
          deposit(type, meta, count) {
            const stack = pack.find(i => i.type === type && i.count >= count)
            const slot = slots.indexOf(null)
            assert.ok(slot >= 0)
            slots[slot] = { ...stack, count }
            stack.count -= count
          } }
      }
      bot.dig = async ({ position, name }) => {
        if (position.equals(source)) assert.equal(cargo[0], null)
        assert.ok(blocks.delete(String(position)))
        bot.entities.drop = { name: 'item', position: new Vec3(position.x, 64, position.z), stack: item(name) }
      }
      bot.advance = () => {
        const goal = bot.pathfinder.goal
        if (!goal) return
        bot.entity.position = new Vec3(goal.x, goal.y, goal.z)
        const drop = bot.entities.drop
        if (drop?.position.equals(bot.entity.position)) {
          pack.push(drop.stack)
          delete bot.entities.drop
        }
      }
    }
  })
  if (!solo) helper.say(line, 'Main')
  for (let n = 0; n < 80 && main.ctx.demolish; n++) {
    for (const p of solo ? [main] : [helper, main]) {
      if (!p.ctx.demolish) continue
      p.ctx.demolish.settle = 0
      await p.tick()
      p.bot.advance()
    }
  }
  assert.match(main.lines.at(-1), /demolition done: 3 removed, 16 deposited/)
  assert.deepEqual(helper.lines, [])
  assert.equal(storage.size, 2)
  const [spot, contents] = [...storage][1]
  assert.ok(Math.max(Math.abs(spot.x), Math.abs(spot.z)) > 4 && Math.max(Math.abs(spot.x), Math.abs(spot.z)) <= 14)
  assert.ok(main.lines.at(-1).includes(String(spot)))
  assert.deepEqual(Object.fromEntries(contents.filter(Boolean).map(i => [i.name, i.count])),
    { diamond: 13, chest: 1, stone_bricks: 1, scaffolding: 1 })
  assert.equal(blocks.size, 3)
  assert.equal(main.bot.blockAt(outside).name, 'glass')
  assert.equal(main.bot.blockAt(new Vec3(0, 63, 3)).name, 'air')
  assert.equal(main.bot.blockAt(new Vec3(0, 63, 0)).name, 'dirt')
})

for (const solo of [true, false]) test('stop and blocked restart via chat: ' + (solo ? 'solo' : 'swarm'), async t => {
  const { main, helper, line, blocks } = pair(t, solo)
  const position = new Vec3(2, 64, 0)
  blocks.set(String(position), { position, name: 'bedrock', diggable: false })
  if (!solo) helper.say(line, 'Main')
  main.say('stop')
  if (!solo) await helper.tick()
  assert.ok(!main.ctx.demolish && !helper.ctx.demolish)
  assert.ok(!main.lines.some(l => l.startsWith('demolition done')))
  main.say('demolish 4')
  if (!solo) helper.say(main.lines.filter(l => l.startsWith('swarm demolish ')).at(-1), 'Main')
  for (let n = 0; n < 10 && main.ctx.demolish; n++) {
    if (!solo) await helper.tick()
    await main.tick()
  }
  assert.match(main.lines.at(-1), solo ? /demolition partial: .*1 left .*blocked at \(2, 64, 0\)/ : /demolition incomplete-partial: .*1 left/)
  assert.equal(blocks.size, 1)
  assert.deepEqual(helper.lines, [])
})

// g7kc: prod 2026-12-18 — helpers whose strip ended short were released at
// once and the leader dug three strips alone; a fall death dropped the order.
test('v2 fleet: a strip that ends short is dug again by its own member before the leader takes it', async t => {
  const fleet = fleetOf(t, ['B2', 'B3'])
  const blocks = new Map()
  for (let x = -8; x <= 8; x++) {
    const position = new Vec3(x, 64, 0)
    blocks.set(String(position), { position, name: 'stone', boundingBox: 'block' })
  }
  const air = position => ({ position, name: 'air', boundingBox: 'empty' })
  const digs = {}
  let flaky = 2 // B3's first digs fail (lag, a mob hit): the strip ends partial
  for (const [k, b] of fleet.entries()) {
    b.bot.entity.position = new Vec3([-4, 4][k] + 0.5, 64, 1.5)
    b.bot.blockAt = p => blocks.get(String(p)) || (p.y < 64 ? { position: p, name: 'stone', boundingBox: 'block' } : air(p))
    b.bot.dig = async block => {
      if (b.name === 'B3' && flaky-- > 0) return
      blocks.delete(String(block.position)); digs[b.name] = (digs[b.name] || 0) + 1
    }
  }
  for (const b of fleet) b.say('demolish 8')
  const [leader, b3] = fleet
  b3.say(leader.lines.find(l => l.startsWith('swarm demolish ')), leader.name)
  for (let n = 0; n < 80 && leader.ctx.demolish; n++) {
    for (const b of fleet) {
      if (b.ctx.demolish) b.ctx.demolish.settle = 0
      await b.tick()
      const g = b.bot.pathfinder.goal
      if (g && b.ctx.demolish) b.bot.entity.position = new Vec3(g.x + 0.5, 64, 1.5) // the walk arrives
    }
  }
  assert.ok(!leader.ctx.demolish)
  assert.equal(blocks.size, 0)
  assert.equal(digs.B3, 8) // its whole strip, nothing left to the leader
  assert.equal(digs.B2, 9)
  assert.match(leader.lines.at(-1), /^demolition done: 17 removed/)
})

test('a death pauses the strip (no cancel) and a paused member keeps its heartbeat', async t => {
  const { main, helper, line } = pair(t)
  helper.say(line, 'Main')
  await helper.tick()
  const job = helper.ctx.demolish
  const { handleDeath } = require('../src/index')
  const log = console.log
  console.log = () => {}
  try { handleDeath(helper.bot, null) } finally { console.log = log }
  assert.equal(helper.ctx.demolish, job)
  const beat = job.team.base + '.1'
  const stale = () => {
    const entry = JSON.parse(fs.readFileSync(beat, 'utf8'))
    fs.writeFileSync(beat, JSON.stringify({ ...entry, at: Date.now() - 40000 }))
  }
  stale()
  swarm.heartbeat(job) // a tick that fight or flee owned
  assert.ok(Date.now() - JSON.parse(fs.readFileSync(beat, 'utf8')).at < 1000)
  job.team.ran -= 181000 // held elsewhere too long: the strip is given up as silent
  stale()
  swarm.heartbeat(job)
  assert.ok(Date.now() - JSON.parse(fs.readFileSync(beat, 'utf8')).at > 30000)
  assert.ok(main.ctx.demolish)
})

test('after helper retries the leader rechecks the remaining chest before breaking it', async t => {
  const { main, helper, line, blocks } = pair(t)
  const position = new Vec3(2, 64, 0)
  blocks.set(String(position), { position, name: 'chest', getProperties: () => ({ type: 'single' }) })
  let attempts = 0, checks = 0
  helper.bot.openChest = async () => { attempts++; throw Error('unavailable window') }
  helper.bot.dig = async () => assert.fail('unverified chest')
  main.bot.openChest = async () => {
    checks++
    return { inventoryStart: 27, slots: Array(27).fill(null), close() {} }
  }
  main.bot.dig = async b => {
    assert.equal(checks, 1)
    blocks.delete(String(b.position))
  }
  helper.say(line, 'Main')
  for (let i = 0; i < 50 && main.ctx.demolish; i++) {
    for (const p of [helper, main]) {
      if (p.ctx.demolish) p.ctx.demolish.settle = 0
      await p.tick()
    }
  }
  assert.equal(attempts, 3)
  assert.equal(checks, 1)
  assert.equal(blocks.size, 0)
  assert.match(main.lines.at(-1), /demolition done: 1 removed/)
})

test('helper reports a dry barrier ceiling once without restarting its strip', async t => {
  const { main, helper, line, blocks } = pair(t)
  const position = new Vec3(2, 65, 0)
  blocks.set(String(position), { position, name: 'barrier', diggable: false })
  helper.say(line, 'Main')
  const strip = helper.ctx.demolish
  for (let n = 0; n < 15 && main.ctx.demolish; n++) {
    if (helper.ctx.demolish) await helper.tick()
    await main.tick()
  }
  assert.equal(strip.retries || 0, 0)
  assert.match(main.lines.at(-1), /demolition incomplete-partial: .*1 left .*blocked at \(2, 65, 0\)/)
})
