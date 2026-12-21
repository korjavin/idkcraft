// idkcraft-neuc.2: BOT_BODY switch (selectBody/main wiring) + bridge
// createBot lifecycle/state-mapping tests. Run: `cd bot && npm test`.
'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { execFile, spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const { selectBody, runArgsFor, runOnce } = require('../src/index')
const bridge = require('../src/bridge/index')
const { BaritoneBot, MinimalVec, createBot } = bridge
const { FakeTransport } = require('../src/bridge/transport')
const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function once(emitter, name, ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${name}`)), ms)
    emitter.once(name, (...args) => { clearTimeout(timer); resolve(args) })
  })
}
// The handshake logs its progress; tests assert on seams, not the log.
async function quiet(fn) {
  const orig = console.log
  console.log = () => {}
  try {
    return await fn()
  } finally {
    console.log = orig
  }
}

describe('selectBody (BOT_BODY switch)', () => {
  it('defaults to the same bridge and idle rules as explicit baritone', () => {
    for (const BOT_USERNAME of ['IdkBody', '', undefined]) {
      assert.deepEqual(selectBody({ BOT_USERNAME }), selectBody({ BOT_USERNAME, BOT_BODY: 'baritone' }))
    }
  })

  it('normalizes tick guards before bridge creation on every connection', async (t) => {
    const prev = process.env.BOT_BODY
    const seen = []
    t.mock.method(bridge, 'createBot', () => {
      seen.push(process.env.BOT_BODY)
      throw new Error('test disconnect')
    })
    try {
      delete process.env.BOT_BODY
      await assert.rejects(runOnce({ username: 'IdkBody' }), /test disconnect/)
      await assert.rejects(runOnce({ username: 'IdkBody' }), /test disconnect/)
      process.env.BOT_BODY = 'mineflayer'
      assert.throws(() => runOnce({ username: 'IdkBody' }), /BOT_BODY/)
      assert.deepEqual(seen, ['baritone', 'baritone'])
    } finally {
      if (prev === undefined) delete process.env.BOT_BODY
      else process.env.BOT_BODY = prev
    }
  })

  it('rejects the obsolete mineflayer body before joining or idling', () => {
    assert.match(selectBody({ BOT_BODY: 'mineflayer' }).fatal, /mineflayer/)
  })

  it('baritone with a name hands runOnce the bridge factory + tag', () => {
    const sel = selectBody({ BOT_BODY: 'baritone', BOT_USERNAME: 'IdkBody' })
    assert.equal(sel.name, 'baritone')
    assert.equal(sel.createBot, bridge.createBot)
    assert.equal(sel.bodyTag, ' body=baritone')
    assert.ok(!sel.fatal && !sel.idle)
  })

  it('baritone with an empty or missing name idles (never joins as IdkBot)', () => {
    assert.equal(selectBody({ BOT_BODY: 'baritone', BOT_USERNAME: '' }).idle, true)
    assert.equal(selectBody({ BOT_BODY: 'baritone' }).idle, true)
  })

  it('unknown bodies are fatal with a one-line message', () => {
    const sel = selectBody({ BOT_BODY: 'bogus' })
    assert.ok(typeof sel.fatal === 'string' && sel.fatal.includes('bogus'))
    assert.equal(sel.fatal.includes('\n'), false)
  })

  it('runArgsFor passes the bridge and tag by default', () => {
    const v2 = runArgsFor(selectBody({ BOT_USERNAME: 'IdkBody' }), { host: 'mc' })
    assert.equal(v2.host, 'mc')
    assert.equal(v2.createBot, bridge.createBot)
    assert.equal(v2.bodyTag, ' body=baritone')
  })
})

describe('runOnce bodyTag (spawned-as line)', () => {
  function tagBot() {
    const bot = new EventEmitter()
    bot.username = 'IdkBot'
    bot.players = {}
    bot.entities = {}
    bot.health = 20
    bot.food = 20
    bot.entity = { position: { x: 0, y: 64, z: 0 } }
    bot.spawnPoint = { x: 0, y: 64, z: 0 }
    bot.registry = require('minecraft-data')('1.21.1')
    bot.pathfinder = { isMoving: () => false, stop: () => {}, setGoal: () => {}, setMovements: () => {} }

    bot.quit = () => {}
    bot.chat = () => {}
    return bot
  }
  function tagBrain() {
    return { async decide() { return { action: 'idle' } } }
  }
  async function spawnLine(extraArgs, bot = tagBot()) {
    const lines = []
    const origLog = console.log
    console.log = (l) => { lines.push(String(l)) }
    try {
      runOnce({
        host: 'x', port: 1, username: 'IdkBot', tickMs: 10, idleTickMs: 100000,
        brain: tagBrain(), leaveAfterMs: 0, followName: '',
        createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }),
        ...extraArgs,
      }).then(() => {}, () => {})
      bot.emit('spawn')
      await sleep(50)
      return lines.find((l) => l.startsWith('spawned as')) || null
    } finally {
      console.log = origLog
    }
  }

  it('installs the runtime timer on a body that supports native chunk timing', async () => {
    const bot = tagBot()
    let timer
    bot.setChunkApplyTimer = start => { timer = start }
    await spawnLine({ bodyTag: ' body=baritone' }, bot)
    assert.equal(timer, require('../src/metrics').timeChunkApply)
  })

  it('v1 line is byte-identical (no tag by default)', async () => {
    assert.equal(await spawnLine({}), 'spawned as IdkBot')
  })

  it('v2 line gains the body tag', async () => {
    assert.equal(await spawnLine({ bodyTag: ' body=baritone' }), 'spawned as IdkBot body=baritone')
  })
})

describe('bridge self-containment', () => {
  it('bot/src/bridge/* never requires bot/src outside bridge/', () => {
    const dir = path.join(__dirname, '..', 'src', 'bridge')
    const pkg = require('../package.json')
    const declared = new Set([
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {}),
    ])
    const bad = []
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.js')) continue
      const text = fs.readFileSync(path.join(dir, f), 'utf8')
      for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const target = m[1]
        if (target.startsWith('node:')) continue
        if (target.startsWith('.')) {
          const resolved = path.posix.normalize(path.posix.join('src/bridge', target))
          if (!resolved.startsWith('src/bridge/')) bad.push(`${f}: ${target} escapes bridge/`)
        } else if (!declared.has(target)) {
          bad.push(`${f}: ${target} is not a declared dependency`)
        }
      }
    }
    assert.deepEqual(bad, [])
  })
})

describe('createBot lifecycle on FakeTransport', () => {
  function rig(state = {}) {
    const transport = new FakeTransport(state)
    const consoleLines = []
    const inj = { transport, consoleSend: async (line) => { consoleLines.push(line); return true } }
    return { transport, consoleLines, inj }
  }

  it('handshakes (console connect, hello, first state) then login+spawn', async () => {
    const { consoleLines, inj, transport } = rig()
    const order = []
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, inj)
      bot.on('login', () => order.push('login'))
      bot.on('spawn', () => order.push('spawn'))
      bot.on('error', () => {})
      await once(bot, 'spawn')
      assert.deepEqual(order, ['login', 'spawn'])
      assert.deepEqual(consoleLines, ['connect x 1'])
      assert.equal(bot.username, 'IdkBody')
      assert.equal(bot.version, '26.1.2')
      assert.equal(bot.protocolVersion, 775)
      assert.equal(bot.supportsNativePlacement, false)
      assert.equal(bot.supportsGuardedDig, false) // older hello lacks the capability
      assert.equal(bot.registry && bot.registry.version && bot.registry.version.minecraftVersion, '26.1')
      assert.deepEqual([bot.entity.position.x, bot.entity.position.y, bot.entity.position.z], [0, 64, 0])
      assert.equal(typeof bot.loadPlugin, 'function')
      bot.loadPlugin() // adapter compatibility
      const endP = once(bot, 'end')
      bot.quit('test done')
      const [reason] = await endP
      assert.equal(reason, 'test done')
      assert.ok(transport.connected === false)
    })
    assert.deepEqual(consoleLines.slice(-1), ['disconnect'])
  })

  it('unknown hello.mc surfaces as error, never spawn', async () => {
    // FakeTransport answers hello from code; override the one call.
    const transport = new FakeTransport()
    const origCall = transport.call.bind(transport)
    transport.call = async (method, params) => (method === 'hello' ? { mod: 'idkcraft-bridge', v: 0, mc: 'bogus-9.9' } : origCall(method, params))
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, { transport, consoleSend: async () => true })
      let spawned = false
      bot.on('spawn', () => { spawned = true })
      const [err] = await once(bot, 'error')
      assert.ok(String(err && err.message).includes('no minecraft-data'))
      assert.equal(spawned, false)
      await bot.stop()
    })
  })

  it('enables checked dig only after the native body advertises it', async () => {
    const { inj, transport } = rig()
    const call = transport.call.bind(transport)
    transport.call = async (method, params) => {
      const response = await call(method, params)
      return method === 'hello' ? { ...response, guardedDig: true, nativePlacement: true } : response
    }
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, inj)
      await once(bot, 'spawn')
      assert.equal(bot.supportsNativePlacement, true)
      assert.equal(bot.supportsGuardedDig, true)
      const end = once(bot, 'end')
      bot.quit('test done')
      await end
    })
  })

  it('socket close while connected ends the bot (runOnce fatal()s = reconnect)', async () => {
    const { inj, transport } = rig()
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, inj)
      bot.on('error', () => {})
      await once(bot, 'spawn')
      const endP = once(bot, 'end')
      transport.close()
      const [reason] = await endP
      assert.equal(reason, 'bridge closed')
      await bot.stop()
    })
  })

  it('client leaving the world after spawn ends the bot (rejoin via restart, neuc.20)', async () => {
    const transport = new FakeTransport({ pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true } })
    const bot = new BaritoneBot(transport, { Vec3, registry: { blocksByName: {} }, username: 'IdkBody', leftWorldMs: 30 })
    const ends = []
    bot.on('end', (r) => ends.push(r))
    await bot.start({ pollMs: 0 })
    transport.state.pos = null // server disconnect: mod serves the null snapshot
    await bot.refresh()
    assert.deepEqual(ends, [], 'a single null poll is within the grace (respawn/dimension flap)')
    await sleep(50)
    await bot.refresh()
    assert.equal(ends.length, 1)
    assert.match(String(ends[0]), /left world/)
    await bot.refresh()
    assert.equal(ends.length, 1, 'end fires exactly once')
    await bot.stop()
  })

  it('a brief out-of-world flap that returns does not end the bot (neuc.20)', async () => {
    const transport = new FakeTransport({ pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true } })
    const bot = new BaritoneBot(transport, { Vec3, registry: { blocksByName: {} }, username: 'IdkBody', leftWorldMs: 30 })
    const ends = []
    bot.on('end', (r) => ends.push(r))
    await bot.start({ pollMs: 0 })
    transport.state.pos = null
    await bot.refresh()
    transport.state.pos = { x: 1, y: 64, z: 1, yaw: 0, pitch: 0, onGround: true }
    await bot.refresh()
    await sleep(50)
    await bot.refresh()
    assert.deepEqual(ends, [])
    await bot.stop()
  })

  it('quit stops Baritone before the console disconnect (neuc.20)', async () => {
    const transport = new FakeTransport({ pos: { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true } })
    const lines = []
    const bot = new BaritoneBot(transport, {
      Vec3, registry: { blocksByName: {} }, username: 'IdkBody',
      console: { send: async (line) => { lines.push(`${line} after=${transport.state.baritone}`); return true } },
    })
    await bot.start({ pollMs: 0 })
    const endP = once(bot, 'end')
    bot.quit('test done')
    const [reason] = await endP
    assert.equal(reason, 'test done')
    assert.deepEqual(lines, ['disconnect after=#stop'], 'Baritone is stopped before the client leaves the world')
  })

  it('no spawn until the first state with a non-null pos', async () => {
    const { inj, transport } = rig({ pos: null })
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, inj)
      bot.on('error', () => {})
      let spawned = false
      bot.on('spawn', () => { spawned = true })
      await sleep(300)
      assert.equal(spawned, false)
      transport.state.pos = { x: 5, y: 65, z: 5, yaw: 0, pitch: 0, onGround: true, vel: { x: 0, y: 0, z: 0 } }
      await once(bot, 'spawn')
      assert.equal(spawned, true)
      assert.deepEqual([bot.entity.position.x, bot.entity.position.z], [5, 5])
      bot.quit('test done')
      await once(bot, 'end')
    })
  })

  it('three failed console sends error out instead of hanging (revmux 01 core-1)', async () => {
    const transport = new FakeTransport()
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, { transport, consoleSend: async () => false })
      let spawned = false
      bot.on('spawn', () => { spawned = true })
      const [err] = await once(bot, 'error', 15000)
      assert.ok(String(err && err.message).includes('console connect x 1 failed (3 tries)'))
      assert.equal(spawned, false)
      await bot.stop()
    })
  })

  it('a pos that never comes errors on the deadline (revmux 01 core-1)', async () => {
    const { inj } = rig({ pos: null })
    await quiet(async () => {
      const bot = createBot({ host: 'x', port: 1, username: 'IdkBody' }, { ...inj, posTimeoutMs: 300 })
      let spawned = false
      bot.on('spawn', () => { spawned = true })
      const [err] = await once(bot, 'error')
      assert.ok(String(err && err.message).includes('no joined state within 300 ms'))
      assert.equal(spawned, false)
      await bot.stop()
    })
  })
})

describe('bridge state mapping + chat shape', () => {
  function mappedBot(state = {}) {
    const transport = new FakeTransport({
      pos: { x: 1, y: 65, z: 2, yaw: 1.5, pitch: -0.2, onGround: false, vel: { x: 0.5, y: -1, z: 0 } },
      health: 15,
      food: 12,
      oxygen: 7,
      time: { age: 24000 + 6000, timeOfDay: 6000, day: 1, isDay: true },
      spawn: { x: 10, y: 64, z: -3 },
      isRaining: true,
      isSleeping: true,
      dimension: 'minecraft:the_nether',
      gameMode: 1,
      ...state,
    })
    const bot = new BaritoneBot(transport, { Vec3, registry: { blocksByName: {} }, username: 'IdkBody' })
    return { transport, bot }
  }

  it('maps the epic-contract state.get onto mineflayer shapes', async () => {
    const { bot } = mappedBot()
    await bot.start({ pollMs: 0 })
    try {
      assert.deepEqual([bot.entity.position.x, bot.entity.position.y, bot.entity.position.z], [1, 65, 2])
      assert.deepEqual([bot.entity.velocity.x, bot.entity.velocity.y, bot.entity.velocity.z], [0.5, -1, 0])
      assert.equal(bot.entity.yaw, 1.5)
      assert.equal(bot.entity.pitch, -0.2)
      assert.equal(bot.entity.onGround, false)
      assert.equal(bot.health, 15)
      assert.equal(bot.food, 12)
      assert.equal(bot.oxygenLevel, 7)
      assert.equal(bot.time.age, 30000)
      assert.equal(bot.time.timeOfDay, 6000)
      assert.equal(bot.time.day, 1)
      assert.equal(bot.time.isDay, true)
      assert.equal(bot.time.time, 30000)
      assert.equal(bot.time.moonPhase, 1)
      assert.deepEqual([bot.spawnPoint.x, bot.spawnPoint.y, bot.spawnPoint.z], [10, 64, -3])
      assert.equal(bot.isRaining, true)
      assert.equal(bot.isSleeping, true)
      assert.equal(bot.game.dimension, 'the_nether') // minecraft: prefix stripped like mineflayer
      assert.equal(bot.game.gameMode, 'creative') // numeric gameMode mapped like mineflayer
    } finally {
      await bot.stop()
    }
  })

  it('missing optional state keeps the previous values (older mod tolerated)', async () => {
    const { bot } = mappedBot()
    await bot.start({ pollMs: 0 })
    try {
      assert.equal(bot.time.day, 1)
      bot.transport.state.time = null
      bot.transport.state.oxygen = undefined
      bot.transport.state.dimension = undefined
      await bot.refresh()
      assert.equal(bot.time.day, 1)
      assert.equal(bot.oxygenLevel, 7)
      assert.equal(bot.game.dimension, 'the_nether')
    } finally {
      await bot.stop()
    }
  })

  it('MinimalVec.distanceTo measures all three axes (revmux 01 core-4)', () => {
    const d = new MinimalVec(0, 0, 0).distanceTo(new MinimalVec(1, 2, 2))
    assert.equal(d, 3)
  })

  it("failed fire-and-forget calls log, never emit 'error' (runOnce would exit) (revmux 01 core-2)", async () => {
    // A failed #goto reports noPath; a failure superseded by a same-tick
    // stop drops (neuc.4 goal-id invalidation) — two scenarios below.
    async function scenario(failCmd) {
      const transport = new FakeTransport()
      const origCall = transport.call.bind(transport)
      transport.call = async (method, params) => {
        if (method === 'chat.send' || (method === 'baritone.cmd' && failCmd(params.command))) {
          throw new Error('slow client')
        }
        return origCall(method, params)
      }
      const bot = new BaritoneBot(transport, { Vec3, registry: { blocksByName: {} } })
      await bot.start({ pollMs: 0 })
      const seen = { errors: [], statuses: [], resets: [], lines: [] }
      bot.on('error', (e) => seen.errors.push(e))
      bot.on('path_update', (r) => seen.statuses.push(r.status))
      bot.on('path_reset', (r) => seen.resets.push(r))
      const origLog = console.log
      console.log = (l) => { seen.lines.push(String(l)) }
      const restore = () => { console.log = origLog }
      return { transport, bot, seen, restore }
    }
    // Scenario 1: the #goto fails with nobody superseding it.
    {
      const { bot, seen, restore } = await scenario(() => true)
      try {
        bot.chat('hello?')
        // Unsatisfied from fresh feet (neuc.4 short-circuits satisfied goals).
        bot.pathfinder.setGoal(new goals.GoalNear(9, 64, 9, 2))
        await sleep(50)
        assert.deepEqual(seen.errors, [])
        assert.ok(seen.statuses.includes('noPath'), 'a failed cmd still reports noPath')
        assert.ok(seen.lines.some((l) => l.includes('bridge chat.send failed')))
        assert.ok(seen.lines.some((l) => l.includes('bridge baritone.cmd failed')))
      } finally {
        restore()
        await bot.stop()
      }
    }
    // Scenario 2: only the #stop fails, on a live bound goal.
    {
      const { bot, seen, restore } = await scenario((cmd) => /^#stop/.test(cmd || ''))
      try {
        bot.pathfinder.setGoal(new goals.GoalNear(9, 64, 9, 2))
        await sleep(10) // the echo binds: the stop below cancels a live goal
        bot.pathfinder.setGoal(null)
        await sleep(50)
        assert.deepEqual(seen.errors, [])
        assert.deepEqual(seen.resets, ['stopped'])
        assert.ok(seen.lines.some((l) => l.includes('bridge baritone.cmd #stop failed')))
      } finally {
        restore()
        await bot.stop()
      }
    }
  })

  it("chat events arrive as chat + message with position and sender uuid (index.js:1485's shape)", async () => {
    const { bot, transport } = mappedBot()
    await bot.start({ pollMs: 0 })
    try {
      const seen = {}
      bot.on('chat', (username, message) => { seen.chat = [username, message] })
      bot.on('message', (msg, position, uuid) => { seen.message = [String(msg), position, uuid] })
      transport.inject('chat', { username: 'Owner', uuid: 'uuid-1', message: 'where are you', position: 'chat' })
      assert.deepEqual(seen.chat, ['Owner', 'where are you'])
      assert.deepEqual(seen.message, ['where are you', 'chat', 'uuid-1'])
      // h0lo.66: 'message' (uuid cache) before 'chat' (reader), as mineflayer,
      // so a line never borrows the previous sender's uuid.
      const order = []
      bot.on('chat', () => order.push('chat'))
      bot.on('message', () => order.push('message'))
      transport.inject('chat', { username: 'Owner', uuid: 'uuid-2', message: 'build castle', position: 'chat' })
      assert.deepEqual(order, ['message', 'chat'])
    } finally {
      await bot.stop()
    }
  })
})

describe('main() wiring (child process)', () => {
  const INDEX = path.join(__dirname, '..', 'src', 'index.js')

  it('unknown BOT_BODY exits 1 with the one-line message', async () => {
    const { code, stderr } = await new Promise((resolve) => {
      execFile(process.execPath, [INDEX], {
        env: { ...process.env, BOT_BODY: 'bogus', BOT_USERNAME: 'IdkBody' },
        timeout: 15000,
      }, (err, _stdout, stderr) => resolve({ code: err && typeof err.code === 'number' ? err.code : 0, stderr: String(stderr) }))
    })
    assert.equal(code, 1)
    assert.ok(stderr.includes('unknown BOT_BODY=bogus'), `stderr was: ${stderr.slice(0, 200)}`)
  })

  it('unset BOT_BODY enables keyed work choices before the first connection', async () => {
    const child = spawn(process.execPath, [INDEX], {
      env: { BOT_USERNAME: 'IdkBody', TYPESAFE_API_KEY: 'test', MC_HOST: 'localhost', MC_PORT: '1', METRICS_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      let out = ''
      child.stdout.on('data', (d) => { out += String(d) })
      const deadline = Date.now() + 15000
      while (!out.includes('workChoice=') && child.exitCode === null && Date.now() < deadline) await sleep(100)
      assert.match(out, /workChoice=jev/)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('baritone with an empty name logs v2 idle once and stays up', async () => {
    const child = spawn(process.execPath, [INDEX], {
      env: { ...process.env, BOT_BODY: 'baritone', BOT_USERNAME: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      let out = ''
      child.stdout.on('data', (d) => { out += String(d) })
      const deadline = Date.now() + 15000
      while (!out.includes('v2 idle: BOT_USERNAME empty') && Date.now() < deadline) await sleep(100)
      assert.ok(out.includes('v2 idle: BOT_USERNAME empty'), `stdout was: ${out.slice(0, 200)}`)
      assert.equal(child.exitCode, null, 'idle never exits')
      assert.equal(out.split('v2 idle').length - 1, 1, 'logged once')
    } finally {
      child.kill('SIGKILL')
    }
  })
})
