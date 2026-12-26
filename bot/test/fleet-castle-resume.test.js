'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const blueprint = require('../src/castle')
const { castleSite } = require('../src/chat')
const fleet = require('../src/fleet-castle')
const { setup, names, owner, key } = require('./fixtures/fleet-castle')

const order = 'build castle 80'
const version = blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, 80)

async function tick(c) {
  c.activate()
  await c.ticker.tick()
  await new Promise(resolve => setImmediate(resolve))
}

function searchWorld(t) {
  const { client, blocks } = setup(t)
  const scout = client(names[0]), peer = client(names[1])
  const speaker = scout.bot.players[owner].entity
  const { site } = castleSite(speaker.position, speaker.yaw, version)
  blocks.set(key(site), 'barrel')
  delete peer.bot.players[owner].entity
  return { scout, peer, speaker, blocks, site, client }
}

for (const trigger of ['sighting', 'arrival', 'autonomous']) {
  test(`fleet site search survives automatic work on ${trigger} and both listeners build the published castle`, async t => {
    const { scout, peer, speaker, blocks, site } = searchWorld(t)
    const { bot, ctx } = scout
    const publish = t.mock.method(fleet, 'publish')
    // Supply the builders when the site is accepted so other work during
    // the sliced search cannot alter the candidate terrain.
    for (const c of [scout, peer]) c.bot.inventory.items = () => c.ctx.castle ? [c.item] : []
    bot.entity.position = new Vec3(35, 64, 0)
    delete bot.players[owner].entity
    if (trigger === 'autonomous') {
      ctx.autonomous = true
      scout.ticker.setFollow(owner)
    } else {
      ctx.resumeWork = true // armed by the far, unseen spawn handler
      ctx.unseenTicks = 10
      await tick(scout)
      assert.match(ctx.lastGoalKey, /^return-spawn:/)
    }
    bot.players[owner].entity = speaker
    scout.say(order)
    peer.say(order)
    const waiting = peer.ctx.pendingSearch
    peer.ctx.resumeWork = true
    peer.bot.entity.position = peer.bot.spawnPoint
    await tick(peer)
    assert.ok(peer.ctx.work && peer.ctx.pendingSearch === waiting && !waiting.cursor)
    const pending = ctx.pendingSearch
    assert.ok(pending?.cursor)
    const cursor = pending.cursor
    if (trigger === 'arrival') {
      delete bot.players[owner].entity
      bot.entity.position = bot.spawnPoint
    } else if (trigger === 'autonomous') {
      delete bot.players[owner]
    }

    await tick(scout)
    assert.equal(ctx.work, true)
    assert.ok(ctx.pendingSearch === pending, 'automatic work cancelled the accepted search')
    assert.equal(pending.cursor, cursor)
    assert.ok(cursor.cache.size > 0)
    assert.ok(fleet.lastSearch(bot, pending.ticket) > 0)
    if (bot.players[owner]) delete bot.players[owner].entity
    for (let i = 0; i < 160 && !ctx.castle; i++) await tick(scout)
    assert.ok(ctx.castle?.fleetId)
    assert.notDeepEqual(ctx.castle.site, site)
    await tick(peer)
    assert.equal(peer.ctx.castle.fleetId, ctx.castle.fleetId)
    assert.deepEqual(peer.ctx.castle.site, ctx.castle.site)
    assert.equal(fleet.read(peer.bot, pending.ticket).fleetId, ctx.castle.fleetId)
    assert.equal(publish.mock.callCount(), 1)
    const plan = blueprint.absPlan(ctx.castle.site, ctx.castle.rot, ctx.castle.blueprintVersion)
    for (const c of [scout, peer]) {
      const a = ctx.castle.site
      c.bot.entity.position = new Vec3(a.x + 13, a.y, a.z + 13)
      const before = c.bot.placed.length
      for (let i = 0; i < 12 && c.bot.placed.length === before; i++) await tick(c)
      assert.ok(c.bot.placed.length > before, c.ctx.castle.status)
      const placed = key(c.bot.placed[before])
      assert.equal(plan.at.get(placed)?.kind, 'stone')
      assert.equal(blocks.get(placed), 'cobblestone')
    }
    assert.equal(blocks.get(key(site)), 'barrel')
  })
}

for (const command of ['stop', 'follow me', 'go work', 'build farm', 'castle forget']) {
  test(`${command} supersedes an accepted but unpublished fleet search`, async t => {
    const { scout, peer, client } = searchWorld(t)
    scout.ctx.resumeWork = true
    scout.say(order)
    const pending = scout.ctx.pendingSearch
    await tick(scout)
    assert.ok(scout.ctx.pendingSearch === pending)
    const slices = pending.cursor.cache.size
    const attempt = t.mock.method(fleet, 'publish')
    if (command === 'castle forget') {
      peer.say(order)
      peer.say(command) // scout missed retirement, sees the tombstone next tick
    } else scout.say(command)
    await tick(scout)
    assert.equal(scout.ctx.pendingSearch, null)
    assert.equal(pending.cursor.cache.size, slices)
    await tick(scout)
    const restarted = client(scout.bot.username)
    restarted.restore()
    await tick(restarted)
    assert.ok(!restarted.ctx.pendingSearch)
    assert.ok(!restarted.ctx.castle && !scout.ctx.castle)
    assert.equal(attempt.mock.callCount(), 0)
    assert.equal(fleet.read(scout.bot, pending.ticket)?.closed, ['castle forget', 'stop'].includes(command) ? true : undefined)
    if (command === 'follow me') assert.equal(restarted.ctx.followName, owner)
    if (command === 'build farm') assert.equal(scout.ctx.farmBuild.ordered, true)
  })
}

test('automatic work still clears the private castle search', async t => {
  const { scout } = searchWorld(t)
  scout.ctx.resumeWork = true
  scout.say(names[0] + ': ' + order)
  const p = scout.ctx.pendingSearch
  assert.ok(p?.cursor && !p.ticket)
  await tick(scout)
  assert.equal(scout.ctx.work, true)
  assert.equal(scout.ctx.pendingSearch, null)
  assert.ok(!scout.ctx.castle)
})

function connect(scout, options = {}) {
  scout.activate()
  const { EventEmitter } = require('node:events')
  const bot = Object.assign(new EventEmitter(), scout.bot)
  delete bot.on
  delete bot.once
  bot.registry = require('minecraft-data')('1.21.1')
  bot.loadPlugin = () => {}
  bot.pathfinder.setMovements = () => {}
  require('../src/index').runOnce({
    createBot: () => bot, username: bot.username, brain: require('../src/brain').stubBrain,
    followName: '', leaveAfterMs: 0, tickMs: 60000, ...options,
  })
  return bot
}

for (const mode of ['work', 'saved follow', 'configured follow', 'stop', 'manual']) {
  test(`distant fleet restart with roster-only owner respects ${mode}`, async t => {
    const { client } = setup(t)
    const first = client(names[0])
    first.bot.spawnPoint = first.bot.spawnPoint.offset(128, 0, 0)
    first.say('build castle 10')
    if (mode === 'saved follow') first.say('follow me')
    const { site, fleetId } = first.ctx.castle
    const fresh = client(names[0])
    fresh.bot.spawnPoint = first.bot.spawnPoint
    fresh.bot.entity.position = new Vec3(site.x + 2, site.y, site.z + 2)
    // bridge/entities.js keeps the roster entry with entity=null out of range.
    fresh.bot.players[owner].entity = null
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const bot = connect(fresh, {
      autonomous: mode !== 'manual', followName: mode === 'configured follow' ? owner : '',
      tickMs: 100, idleTickMs: 100,
    })
    if (mode === 'stop') bot.emit('chat', owner, 'stop')
    bot.emit('spawn')
    const ctx = bot._tickerCtx
    assert.equal(ctx.castle?.fleetId, fleetId)
    assert.equal(ctx.work, mode === 'work')
    async function advance() {
      t.mock.timers.tick(100)
      await new Promise(resolve => setImmediate(resolve))
    }
    if (mode !== 'work') {
      await advance()
      if (mode === 'stop') assert.equal(ctx.paused, true)
      else assert.match(ctx.lastGoalKey, /^return-spawn:/)
      if (!mode.endsWith('follow')) return
      delete bot.players[owner]
    }
    for (let i = 0; i < 8 && !bot.placed.length; i++) {
      await advance()
      assert.doesNotMatch(ctx.lastGoalKey, /^return-spawn:/)
    }
    assert.ok(bot.placed.length, ctx.castle.status)
  })
}

test('initial work adoption preserves a broadcast received before the spawn callback', t => {
  const { scout } = searchWorld(t)
  const bot = connect(scout)
  bot.emit('chat', owner, order)
  const ctx = bot._tickerCtx
  const pending = ctx.pendingSearch
  assert.ok(pending?.ticket && pending.cursor)
  t.after(() => pending.ticker.destroy())
  bot.emit('spawn')
  assert.equal(ctx.work, true)
  assert.ok(ctx.pendingSearch === pending)
})

test('owner fleet survey holds the loaded terrain against ambient work until cancellation', async t => {
  const { scout } = searchWorld(t)
  const { bot, ctx } = scout
  scout.say(order)
  assert.ok(ctx.pendingSearch?.origin)
  ctx.work = true
  ctx.lastGoalKey = 'gohome'
  bot.pathfinder.goal = { x: 200, y: 64, z: 0 }
  scout.activate()
  const { decision } = await scout.ticker.tick()
  assert.equal(decision.action, 'idle')
  assert.equal(ctx.wait.reason, 'castle-survey')
  assert.ok(!bot.pathfinder.goal)
  assert.ok(ctx.pendingSearch?.cursor.cache.size > 0)
  scout.say('stop')
  assert.equal(ctx.pendingSearch, null)
})
