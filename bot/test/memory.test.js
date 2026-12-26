'use strict'

// Disk memory (idkcraft-hlk): homes, resource finds, explored chunks and
// danger spots survive a restart via one JSON file.

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const memory = require('../src/memory')
const resources = require('../src/resources')
const danger = require('../src/danger')
const { Vec3 } = require('vec3')

const SPAWN_A = { x: 0, y: 64, z: 0 }
const SPAWN_B = { x: 1000, y: 70, z: -500 }

function botAt(spawn) {
  return { username: 'MemBot', spawnPoint: { ...spawn } }
}

function homeAt(x, y, z) {
  return {
    site: { x, y, z },
    interior: { min: { x: x + 1, y, z: z + 1 }, max: { x: x + 2, y: y + 1, z: z + 2 } },
    door: { x: x + 1, y, z },
    table: null,
    built: false,
  }
}

let dir = null
let file = null
let prevEnv = null

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlk-'))
  file = path.join(dir, 'bot.json')
  prevEnv = process.env.BOT_MEMORY_FILE
  process.env.BOT_MEMORY_FILE = file
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.BOT_MEMORY_FILE
  else process.env.BOT_MEMORY_FILE = prevEnv
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) { /* tmp best-effort */ }
})

function fillCtx(ctx, now) {
  ctx.home = homeAt(10, 64, 20)
  ctx.home.built = true
  ctx.home.table = { x: 11, y: 64, z: 20 }
  resources.noteSpots(ctx, [
    { x: 12, y: 60, z: 22, name: 'iron_ore' },
    { x: -5, y: 64, z: 8, name: 'oak_log' },
  ], now)
  ctx.explore = { visited: new Set(['0,0', '1,0', '-3,2']) }
  danger.mark(ctx, { x: 30, y: 64, z: 30 }, now)
}

describe('disk memory', () => {
  it('restores an unfinished house order without changing the postponed farm', () => {
    const bot = botAt(SPAWN_A)
    const home = { ...homeAt(10, 64, 20), ownerRequestedBuild: true }
    const farmBuild = { site: { x: 30, y: 64, z: 20 }, built: false, ordered: true }
    const farmbuild = require('../src/behaviours/farmbuild')
    const day = { time: 'day' }
    assert.equal(memory.save(bot, { home, farmBuild }, file), true)
    const restored = {}
    assert.ok(memory.restore(bot, restored, file))
    assert.deepEqual(restored.farmBuild, farmBuild)
    assert.equal(farmbuild.feasible(day, bot, restored), false)
    assert.equal(restored.hutHome.ownerRequestedBuild, undefined)

    home.built = true
    assert.equal(memory.save(bot, { home, farmBuild }, file), true)
    const complete = {}
    assert.ok(memory.restore(bot, complete, file))
    assert.equal(complete.home.ownerRequestedBuild, undefined)
    assert.equal(farmbuild.feasible(day, bot, complete), true)
  })

  it('preserves recent flat surfaces across restarts without blocking another dimension or a higher layer', () => {
    const surfaces = require('../src/flat-surfaces')
    const bot = { ...botAt(SPAWN_A), game: { dimension: 'overworld' } }
    const ctx = {}
    surfaces.remember(bot, ctx, { cx: 5, cz: 3, r: 4, level: 64 })
    assert.equal(memory.save(bot, ctx, file), true)
    const next = { step: 'castlefetch' }
    memory.restore(bot, next, file)
    const p = new Vec3(9, 64, 3)
    assert.equal(surfaces.protectedFloor(bot, next, p), true)
    assert.equal(require('../src/behaviours/util').denyReason(bot, { name: 'dirt', position: p }, next), 'protected')
    assert.equal(surfaces.protectedFloor(bot, next, p.offset(1, 0, 0)), false)
    assert.equal(surfaces.protectedFloor(bot, next, p.offset(0, 1, 0)), false)
    bot.game.dimension = 'the_nether'
    assert.equal(surfaces.protectedFloor(bot, next, p), false)
  })

  it('round-trips home, resources, visited and danger into a fresh ctx', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)

    const ctx2 = {}
    const back = memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.ok(back)
    // Revived as Vec3 like adoptHome/build produce: craft's blockAt(table)
    // needs the methods, a plain object throws inside prismarine-world.
    assert.ok(ctx2.home.site instanceof Vec3)
    assert.equal(ctx2.home.site.x, 10)
    assert.equal(ctx2.home.built, true)
    assert.ok(ctx2.home.table instanceof Vec3)
    assert.equal(ctx2.home.table.z, 20)
    assert.equal(resources.count(ctx2), 2)
    assert.equal(resources.nearest(ctx2, { x: 12, y: 60, z: 22 }).name, 'iron_ore')
    assert.ok(ctx2.explore.visited instanceof Set)
    assert.ok(ctx2.explore.visited.has('0,0'))
    assert.ok(ctx2.explore.visited.has('-3,2'))
    assert.equal(danger.count(ctx2), 1)
    assert.equal(danger.near(ctx2, { x: 31, z: 31 }), true)
  })

  it('missing file restores nothing and never throws', () => {
    const ctx = {}
    assert.equal(memory.restore(botAt(SPAWN_A), ctx, file), null)
    assert.equal(ctx.home, undefined)
  })

  it('corrupt file restores nothing and never throws', () => {
    fs.writeFileSync(file, '{not json,,,')
    const ctx = {}
    assert.equal(memory.restore(botAt(SPAWN_A), ctx, file), null)
    assert.equal(ctx.home, undefined)
  })

  it('another world is ignored', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    assert.equal(memory.restore(botAt(SPAWN_B), ctx2, file, now), null)
    assert.equal(ctx2.home, undefined)
    assert.equal(resources.count(ctx2), 0)
  })

  it('expired danger marks are dropped, the rest survives', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now - danger.TTL_MS - 1000)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    const back = memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.ok(back)
    assert.equal(danger.count(ctx2), 0)
    assert.ok(ctx2.home.site instanceof Vec3)
    assert.equal(ctx2.home.site.x, 10)
    assert.equal(resources.count(ctx2), 2)
  })

  it('keeps earlier homes, current last, capped', () => {
    const now = Date.now()
    const ctx1 = { home: homeAt(1, 64, 1) }
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = { home: homeAt(2, 64, 2) }
    assert.equal(memory.save(botAt(SPAWN_A), ctx2, file, now), true)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(raw.homes.length, 2)
    assert.deepEqual(raw.homes[1].site, { x: 2, y: 64, z: 2 })
    const ctx3 = {}
    memory.restore(botAt(SPAWN_A), ctx3, file, now)
    assert.ok(ctx3.home.site instanceof Vec3)
    assert.equal(ctx3.home.site.x, 2)
  })

  it('empty snapshot never touches the disk', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const before = fs.readFileSync(file, 'utf8')
    // An 'end' before spawn ever restored (empty ctx, same world) must not
    // clobber the real file with empty stores.
    assert.equal(memory.save(botAt(SPAWN_A), {}, file, now), false)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    // ...nor create a file that was never there.
    const missing = path.join(dir, 'new.json')
    assert.equal(memory.save(botAt(SPAWN_A), {}, missing, now), false)
    assert.equal(fs.existsSync(missing), false)
  })

  it('write is atomic: no tmp litter, save without world key fails clean', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    assert.deepEqual(fs.readdirSync(dir), ['bot.json'])
    assert.equal(memory.save({ username: 'MemBot' }, {}, file, now), false)
  })

  it('throttled save writes once per window', () => {
    const now = Date.now()
    const ctx = {}
    fillCtx(ctx, now)
    const bot = botAt(SPAWN_A)
    // Assert on content, not mtime: two writes microseconds apart share an mtime
    // on ext4/CI (kernel tick granularity), so the old notEqual(mtime) was red there.
    const builtOnDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).homes.at(-1).built
    assert.equal(memory.saveThrottled(bot, ctx, now), true)
    assert.equal(builtOnDisk(), true)
    ctx.home.built = false
    assert.equal(memory.saveThrottled(bot, ctx, now + 1000), false)
    assert.equal(builtOnDisk(), true) // throttled: nothing written
    assert.equal(memory.saveThrottled(bot, ctx, now + memory.SAVE_MIN_MS + 1), true)
    assert.equal(builtOnDisk(), false)
  })

  it('ticker setHome persists; a new ticker with the same file resumes it', () => {
    const index = require('../src/index')
    const bot1 = { username: 'MemBot', spawnPoint: { ...SPAWN_A } }
    const t1 = index.createTicker({ bot: bot1, brain: null })
    t1.setHome(homeAt(7, 64, 9))
    const bot2 = { username: 'MemBot', spawnPoint: { ...SPAWN_A } }
    const t2 = index.createTicker({ bot: bot2, brain: null })
    assert.equal(t2.home(), null)
    t2.loadMemory()
    assert.ok(t2.home().site instanceof Vec3)
    assert.deepEqual({ x: t2.home().site.x, y: t2.home().site.y, z: t2.home().site.z }, { x: 7, y: 64, z: 9 })
  })

  it('runOnce restores before adopting: a saved home skips adoptHome', async () => {
    const { EventEmitter } = require('node:events')
    const index = require('../src/index')
    const goal = require('../src/goal')
    function connBot(spawn) {
      const bot = new EventEmitter()
      bot.username = 'MemBot'
      bot.spawnPoint = { ...spawn }
      bot.players = {}
      bot.entities = {}
      bot.health = 20
      bot.food = 20
      bot.entity = { position: { x: spawn.x, y: spawn.y, z: spawn.z } }
      bot.registry = require('minecraft-data')('1.21.1')
      bot.pathfinder = { isMoving: () => false, stop: () => {}, setGoal: () => {}, setMovements: () => {} }
      bot.loadPlugin = () => {}
      bot.quit = () => {}
      bot.chat = () => {}
      return bot
    }
    const brain = { async decide() { return { action: 'idle', sprint: false, source: 'stub' } } }
    const origAdopt = goal.adoptHome
    let adopts = 0
    goal.adoptHome = (b) => { adopts++; return origAdopt(b) }
    try {
      // Saved home present: load wins, adopt never runs.
      const now = Date.now()
      assert.equal(memory.save(botAt(SPAWN_A), { home: homeAt(7, 64, 9) }, file, now), true)
      const bot = connBot(SPAWN_A)
      runOnceFor(index, bot, brain)
      bot.emit('spawn')
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(adopts, 0)
      assert.equal(bot._tickerCtx.home.site.x, 7)
      // No memory file: adopt runs as before.
      fs.rmSync(file)
      adopts = 0
      const bot2 = connBot(SPAWN_A)
      runOnceFor(index, bot2, brain)
      bot2.emit('spawn')
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(adopts, 1)
      assert.equal(bot2._tickerCtx.home || null, null)
    } finally {
      goal.adoptHome = origAdopt
    }
    function runOnceFor(index, bot, brain) {
      index.runOnce({
        host: 'x', port: 1, username: 'MemBot', tickMs: 60000, idleTickMs: 60000,
        brain, leaveAfterMs: 0, followName: '',
        createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }),
      }).then(() => {}, () => {})
    }
  })

  it("runOnce saves on 'end', even before spawn ever restored", async () => {
    const { EventEmitter } = require('node:events')
    const index = require('../src/index')
    function connBot(spawn) {
      const bot = new EventEmitter()
      bot.username = 'MemBot'
      bot.spawnPoint = { ...spawn }
      bot.players = {}
      bot.entity = { position: { x: spawn.x, y: spawn.y, z: spawn.z } }
      bot.registry = require('minecraft-data')('1.21.1')
      bot.pathfinder = { isMoving: () => false, stop: () => {}, setGoal: () => {}, setMovements: () => {} }
      bot.loadPlugin = () => {}
      bot.quit = () => {}
      bot.chat = () => {}
      return bot
    }
    const brain = { async decide() { return { action: 'idle', sprint: false, source: 'stub' } } }
    const realExit = process.exit
    process.exit = () => { throw new Error('exit') }
    try {
      // Post-spawn end with a home in ctx: the file is written.
      const bot = connBot(SPAWN_A)
      index.runOnce({
        host: 'x', port: 1, username: 'MemBot', tickMs: 60000, idleTickMs: 60000,
        brain, leaveAfterMs: 0, followName: '',
        createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }),
      }).then(() => {}, () => {})
      bot.emit('spawn')
      await new Promise((r) => setTimeout(r, 50))
      bot._tickerCtx.home = homeAt(7, 64, 9)
      assert.throws(() => bot.emit('end', 'boom'), /exit/)
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(raw.homes[raw.homes.length - 1].site.x, 7)
      // Pre-spawn end: the real file keeps its stores, nothing clobbered.
      const now = Date.now()
      const full = {}
      fillCtx(full, now)
      assert.equal(memory.save(botAt(SPAWN_A), full, file, now), true)
      const before = fs.readFileSync(file, 'utf8')
      const bot2 = connBot(SPAWN_A)
      index.runOnce({
        host: 'x', port: 1, username: 'MemBot', tickMs: 60000, idleTickMs: 60000,
        brain, leaveAfterMs: 0, followName: '',
        createBot: () => bot2, pingFn: async () => ({ players: { online: 0 } }),
      }).then(() => {}, () => {})
      assert.throws(() => bot2.emit('end', 'early'), /exit/)
      assert.equal(fs.readFileSync(file, 'utf8'), before)
    } finally {
      process.exit = realExit
    }
  })

  it("runOnce saves before fatal on 'kicked' (Paper shutdown)", async () => {
    const { EventEmitter } = require('node:events')
    const index = require('../src/index')
    function connBot(spawn) {
      const bot = new EventEmitter()
      bot.username = 'MemBot'
      bot.spawnPoint = { ...spawn }
      bot.players = {}
      bot.entity = { position: { x: spawn.x, y: spawn.y, z: spawn.z } }
      bot.registry = require('minecraft-data')('1.21.1')
      bot.pathfinder = { isMoving: () => false, stop: () => {}, setGoal: () => {}, setMovements: () => {} }
      bot.loadPlugin = () => {}
      bot.quit = () => {}
      bot.chat = () => {}
      return bot
    }
    const brain = { async decide() { return { action: 'idle', sprint: false, source: 'stub' } } }
    const realExit = process.exit
    process.exit = () => { throw new Error('exit') }
    try {
      const bot = connBot(SPAWN_A)
      index.runOnce({
        host: 'x', port: 1, username: 'MemBot', tickMs: 60000, idleTickMs: 60000,
        brain, leaveAfterMs: 0, followName: '',
        createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }),
      }).then(() => {}, () => {})
      bot.emit('spawn')
      await new Promise((r) => setTimeout(r, 50))
      bot._tickerCtx.home = homeAt(7, 64, 9)
      // A deploy shutdown arrives as kicked and fatal() would skip 'end':
      // the save must land before the exit.
      assert.throws(() => bot.emit('kicked', 'shutdown'), /exit/)
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(raw.homes[raw.homes.length - 1].site.x, 7)
    } finally {
      process.exit = realExit
    }
  })

  it('runOnce SIGTERM handler saves the live connection', async () => {
    const { EventEmitter } = require('node:events')
    const index = require('../src/index')
    function connBot(spawn) {
      const bot = new EventEmitter()
      bot.username = 'MemBot'
      bot.spawnPoint = { ...spawn }
      bot.players = {}
      bot.entity = { position: { x: spawn.x, y: spawn.y, z: spawn.z } }
      bot.registry = require('minecraft-data')('1.21.1')
      bot.pathfinder = { isMoving: () => false, stop: () => {}, setGoal: () => {}, setMovements: () => {} }
      bot.loadPlugin = () => {}
      bot.quit = () => {}
      bot.chat = () => {}
      return bot
    }
    const brain = { async decide() { return { action: 'idle', sprint: false, source: 'stub' } } }
    const realExit = process.exit
    process.exit = () => { throw new Error('exit') }
    try {
      const bot = connBot(SPAWN_A)
      index.runOnce({
        host: 'x', port: 1, username: 'MemBot', tickMs: 60000, idleTickMs: 60000,
        brain, leaveAfterMs: 0, followName: '',
        createBot: () => bot, pingFn: async () => ({ players: { online: 0 } }),
      }).then(() => {}, () => {})
      bot.emit('spawn')
      await new Promise((r) => setTimeout(r, 50))
      bot._tickerCtx.home = homeAt(7, 64, 9)
      // Container stop: no mineflayer event, only the process handler.
      // (Consumes index.js's once-per-process SIGTERM listener.)
      const area = require('../src/demolition').createJob(
        { game: { dimension: 'overworld', minY: -64, height: 384 } }, { x: 1, y: 65, z: 57 }, 5)
      bot._tickerCtx.demolish = { area, removed: 12, deposited: 3 }
      const write = fs.writeSync
      let report = ''
      try {
        fs.writeSync = (fd, ...args) => {
          if (fd === 1) { report += args[0]; return args[0].length }
          return write(fd, ...args)
        }
        assert.throws(() => process.emit('SIGTERM'), /exit/)
      } finally { fs.writeSync = write }
      assert.match(report, /demolition interrupted by shutdown: 12 removed, 3 deposited/)
      assert.equal(JSON.parse(report.slice(report.indexOf('{'))).id, area.id)
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(raw.homes[raw.homes.length - 1].site.x, 7)
    } finally {
      process.exit = realExit
    }
  })
})

describe('followName persistence (idkcraft-p4s)', () => {
  it('round-trips the follow target through save/restore', () => {
    const ctx1 = {}
    fillCtx(ctx1, 1000)
    ctx1.followName = 'TestFriend'
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, 1000), true)
    const ctx2 = {}
    const back = memory.restore(botAt(SPAWN_A), ctx2, file, 1000)
    assert.ok(back, 'restore works')
    assert.equal(ctx2.followName, 'TestFriend')
    assert.equal(back.follow, 1)
  })

  it('an unrestored pre-spawn save never wipes a stored follow (p4s majors)', () => {
    // Failing-first: end/kicked/error savers run before spawn restores, with
    // an empty ctx — that write must not clobber the file.
    const full = {}
    fillCtx(full, 1000)
    full.followName = 'Gone'
    assert.equal(memory.save(botAt(SPAWN_A), full, file, 1000), true)
    assert.equal(memory.save(botAt(SPAWN_A), {}, file, 2000), false, 'unrestored empty write blocked')
    const ctx = {}
    memory.restore(botAt(SPAWN_A), ctx, file, 2000)
    assert.equal(ctx.followName, 'Gone')
  })

  it('an explicit null revoke clears a stored follow (p4s)', () => {
    assert.equal(memory.save(botAt(SPAWN_A), { followName: 'Gone' }, file, 1000), true)
    assert.equal(memory.save(botAt(SPAWN_A), { followName: null }, file, 2000), true, 'revoke writes')
    const ctx = {}
    memory.restore(botAt(SPAWN_A), ctx, file, 2000)
    assert.equal(ctx.followName, undefined)
  })

  it('follow-only snapshot still saves (no home/resources needed)', () => {
    assert.equal(memory.save(botAt(SPAWN_A), { followName: 'Solo' }, file, 1000), true)
    const ctx2 = {}
    const back = memory.restore(botAt(SPAWN_A), ctx2, file, 1000)
    assert.ok(back, 'restore works')
    assert.equal(ctx2.followName, 'Solo')
  })
})

describe('terminal food route memory', () => {
  it('migrates only recent same-world legacy stamps and keeps a cleared route cleared', () => {
    const now = Date.now()
    const routes = require('../src/food-route-memory')
    const recent = { x: 1, y: 25, z: 3, foodNoPathAt: now - 1000 }
    const expired = { ...recent, x: 2, foodNoPathAt: now - routes.HOLD_MS }
    const bot = botAt(SPAWN_A)
    assert.ok(memory.save(bot, { chests: [expired, recent] }, file, now))
    const ctx = {}
    assert.ok(memory.restore(bot, ctx, file, now))
    assert.deepEqual(ctx.foodChestRoutes, [recent])
    assert.equal(memory.restore(botAt(SPAWN_B), {}, file, now), null)
    // An early save from an unrestored context preserves the legacy failure
    // even when a fresh discovery replaces the original sightings.
    assert.ok(memory.save(bot, { chests: [{ x: 7, y: 65, z: 1 }] }, file, now))
    const restored = {}
    assert.ok(memory.restore(bot, restored, file, now))
    assert.deepEqual(restored.foodChestRoutes, [recent])
    assert.ok(memory.save(bot, { chests: [], foodChestRoutes: [] }, file, now))
    const cleared = {}
    assert.ok(memory.restore(bot, cleared, file, now))
    assert.deepEqual(cleared.foodChestRoutes, [])
  })

  it('stores the newest 32 distinct valid failures even when no sightings remain', () => {
    const now = Date.now()
    const candidate = (n) => ({ x: n, y: 30, z: 0, foodNoPathAt: now - 100 + n })
    const newer = { ...candidate(1), foodNoPathAt: now }
    const rows = [...Array.from({ length: 33 }, (_, i) => candidate(i)), newer,
      { ...newer, x: 2.5 }, { ...newer, x: 100, foodNoPathAt: now + 100000 }]
    const bot = botAt(SPAWN_A)
    assert.ok(memory.save(bot, { foodChestRoutes: rows }, file, now))
    const ctx = {}
    assert.ok(memory.restore(bot, ctx, file, now))
    assert.equal(ctx.foodChestRoutes.length, 32)
    assert.deepEqual(ctx.foodChestRoutes.at(-1), newer)
    assert.ok(ctx.foodChestRoutes.every((r) => Number.isInteger(r.x) && r.x >= 1 && r.x <= 32))
  })
})

describe('gear ledger persistence (idkcraft-ipn.3 round-2)', () => {
  it('round-trips given, finished and made into a fresh ctx', () => {
    const now = Date.now()
    const ctx1 = {
      gearGiven: { iron_sword: 1 },
      gearFinished: { iron_pickaxe: 1 },
      gear: { made: { iron_sword: true, iron_pickaxe: true } },
    }
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true, 'gear alone is information')
    const ctx2 = {}
    const back = memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.ok(back)
    assert.deepEqual(ctx2.gearGiven, { iron_sword: 1 })
    assert.deepEqual(ctx2.gearFinished, { iron_pickaxe: 1 })
    assert.deepEqual(ctx2.gear.made, { iron_sword: true, iron_pickaxe: true })
    assert.equal(back.gear, 4)
  })
  it('empty ledger omits the key; old docs restore without it', () => {
    const now = Date.now()
    const ctx1 = {}
    fillCtx(ctx1, now)
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal('gear' in doc, false)
    const ctx2 = {}
    memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.equal(ctx2.gearGiven, undefined)
    assert.equal(ctx2.gearFinished, undefined)
  })
  it('hand-edited shapes sanitize on restore, never throw', () => {
    const now = Date.now()
    const doc = {
      v: 1,
      world: memory.worldKey(botAt(SPAWN_A)),
      savedAt: now,
      homes: [],
      resources: [],
      visited: [],
      danger: [],
      gear: { given: { iron_sword: 'x', [ 'y'.repeat(65) ]: 1 }, finished: 'nope', made: { iron_sword: 1 } },
    }
    fs.writeFileSync(file, JSON.stringify(doc))
    const ctx = {}
    const back = memory.restore(botAt(SPAWN_A), ctx, file, now)
    assert.ok(back)
    assert.equal(ctx.gearGiven, undefined, 'nothing valid, nothing assigned')
    assert.equal(back.gear, 0)
  })
})

describe('castle blocked why survives a restart (g0z.23 follow-up)', () => {
  const castleCtx = (blocked) => ({ castle: { site: { x: 100, y: 64, z: 200 }, rot: 0, phase: 'body', blocked, parked: false } })

  it('round-trips blocked entries with their why', () => {
    const now = Date.now()
    const ctx1 = castleCtx({
      '1:5': { tries: 2, until: now + 60000, why: 'dig-refused' },
      '1:9': { tries: 1, until: now + 30000, why: 'kept-chest' },
    })
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    assert.ok(memory.restore(botAt(SPAWN_A), ctx2, file, now))
    assert.equal(ctx2.castle.blocked['1:5'].why, 'dig-refused')
    assert.equal(ctx2.castle.blocked['1:9'].why, 'kept-chest')
    assert.equal(ctx2.castle.blocked['1:5'].tries, 2)
  })

  it('h0lo.74: a shelved castle round-trips under its lighthouse; no shelf, no key', () => {
    const now = Date.now()
    const bp = require('../src/castle')
    const home = { site: { x: 500, y: 64, z: 500 }, rot: 1, blueprintVersion: 3, phase: 'complete', blocked: { '3:7': { tries: 1, until: now + 30000, why: 'kept-chest' } }, parked: false, residence: true }
    const tower = { site: { x: 100, y: 64, z: 200 }, rot: 0, blueprintVersion: bp.lighthouseVersion(24), phase: 'body', blocked: {}, parked: false }
    assert.equal(memory.save(botAt(SPAWN_A), { castle: tower, castleShelf: home }, file, now), true)
    const ctx2 = {}
    assert.ok(memory.restore(botAt(SPAWN_A), ctx2, file, now))
    assert.equal(ctx2.castle.blueprintVersion, tower.blueprintVersion)
    assert.deepEqual(ctx2.castleShelf, memory.castleOf(home))
    assert.deepEqual(memory.castleOf(ctx2.castleShelf), memory.castleOf(home))
    // a shelf next to a non-lighthouse castle is dropped on load
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), castle: memory.castleOf(home) }))
    const ctx3 = {}
    assert.ok(memory.restore(botAt(SPAWN_A), ctx3, file, now))
    assert.equal(ctx3.castle.blueprintVersion, 3)
    assert.equal(ctx3.castleShelf, null)
    // without a lighthouse nothing writes a castleShelf key
    const f2 = file + '.b'
    assert.equal(memory.save(botAt(SPAWN_A), { castle: home }, f2, now), true)
    assert.equal('castleShelf' in JSON.parse(fs.readFileSync(f2, 'utf8')), false)
    fs.rmSync(f2, { force: true })
  })

  it('round-trips a retired hole, drops a non-boolean flag (vmzq.27 revmux 02)', () => {
    const now = Date.now()
    const ctx1 = castleCtx({
      '1:5': { tries: 8, until: now + 600000, why: 'protected', retired: true },
      '1:9': { tries: 8, until: now + 600000, why: 'protected', retired: 'yes' },
    })
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    assert.ok(memory.restore(botAt(SPAWN_A), ctx2, file, now))
    assert.equal(ctx2.castle.blocked['1:5'].retired, true)
    assert.equal(ctx2.castle.blocked['1:9'].retired, undefined)
  })

  it('keeps the bounded recovery budget across restart without changing legacy holes (qxql.19)', () => {
    const now = Date.now()
    const legacy = { tries: 3, until: now + 30000, why: 'build-miss', retired: true }
    const blocked = { '1:5': { ...legacy }, '1:6': { ...legacy, recoveries: 1 }, '1:7': { ...legacy, recoveries: 2 }, '1:8': { ...legacy, recoveries: 99 } }
    const invalid = [0, -1, 1.5, '2', null, Infinity]
    invalid.forEach((recoveries, i) => { blocked[`1:${10 + i}`] = { ...legacy, recoveries } })
    assert.equal(memory.save(botAt(SPAWN_A), castleCtx(blocked), file, now), true)
    const restored = {}
    assert.ok(memory.restore(botAt(SPAWN_A), restored, file, now))
    assert.deepEqual(restored.castle.blocked['1:5'], legacy)
    assert.equal(restored.castle.blocked['1:6'].recoveries, 1)
    assert.equal(restored.castle.blocked['1:7'].recoveries, 2)
    assert.equal(restored.castle.blocked['1:8'].recoveries, 2)
    invalid.forEach((_, i) => { assert.equal(restored.castle.blocked[`1:${10 + i}`].recoveries, undefined) })
  })

  it('keeps the recovery window start across restart, clamped to now (qxql.30)', () => {
    const now = Date.now()
    const e = { tries: 3, until: now, why: 'build-miss', retired: true, recoveries: 2 }
    const blocked = { '1:5': { ...e, recoveredAt: now - 1000 }, '1:6': { ...e, recoveredAt: now + 99999 }, '1:7': { ...e, recoveredAt: 'x' }, '1:8': { ...e } }
    assert.equal(memory.save(botAt(SPAWN_A), castleCtx(blocked), file, now), true)
    const r = {}
    assert.ok(memory.restore(botAt(SPAWN_A), r, file, now))
    assert.equal(r.castle.blocked['1:5'].recoveredAt, now - 1000)
    assert.ok(r.castle.blocked['1:6'].recoveredAt <= Date.now(), 'never in the future')
    assert.equal(r.castle.blocked['1:7'].recoveredAt, undefined)
    assert.equal(r.castle.blocked['1:8'].recoveredAt, undefined, 'legacy: no stamp')
  })

  it('drops a non-string why instead of persisting it', () => {
    const now = Date.now()
    const ctx1 = castleCtx({ '1:5': { tries: 1, until: now + 60000, why: { evil: true } } })
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.equal(ctx2.castle.blocked['1:5'].why, undefined)
    assert.equal(ctx2.castle.blocked['1:5'].tries, 1)
  })

  it('round-trips the quarry frame latch, drops a malformed one (vmzq.20)', () => {
    const now = Date.now()
    const ctx1 = castleCtx({})
    ctx1.castle.quarryBase = [61, null, 64, 59]
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.deepEqual(ctx2.castle.quarryBase, [61, null, 64, 59, null, null, null, null]) // pre-ring 4 pads to 8 (vmzq.31)
    const ctx3 = castleCtx({})
    ctx3.castle.quarryBase = [61, 'x', 64]
    assert.equal(memory.save(botAt(SPAWN_A), ctx3, file, now + 1), true)
    const ctx4 = {}
    memory.restore(botAt(SPAWN_A), ctx4, file, now + 1)
    assert.equal(ctx4.castle.quarryBase, undefined)
  })

  it('round-trips an 8-entry ring latch as is (vmzq.31)', () => {
    const now = Date.now()
    const ctx1 = castleCtx({})
    ctx1.castle.quarryBase = [61, null, 64, 59, 62, 62, null, 60]
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.deepEqual(ctx2.castle.quarryBase, [61, null, 64, 59, 62, 62, null, 60])
  })

  it('round-trips pit frames, drops malformed entries and oversize lists (vmzq.46)', () => {
    const now = Date.now()
    const frame = { x: 96, z: 202, dx: -1, dz: 0, lx: 0, lz: 1, base: 64, dead: false }
    const tomb = { x: 96, z: 207, dx: -1, dz: 0, lx: 0, lz: 1, base: 65, dead: true }
    const ctx1 = castleCtx({})
    ctx1.castle.quarryPits = [frame, tomb, { x: 1 }, 'nope', null]
    assert.equal(memory.save(botAt(SPAWN_A), ctx1, file, now), true)
    const ctx2 = {}
    memory.restore(botAt(SPAWN_A), ctx2, file, now)
    assert.deepEqual(ctx2.castle.quarryPits, [frame, tomb])
    const ctx3 = castleCtx({})
    ctx3.castle.quarryPits = Array.from({ length: 65 }, (_, i) => ({ ...frame, x: i }))
    assert.equal(memory.save(botAt(SPAWN_A), ctx3, file, now + 1), true)
    const ctx4 = {}
    memory.restore(botAt(SPAWN_A), ctx4, file, now + 1)
    assert.equal(ctx4.castle.quarryPits, undefined)
  })
})

describe('flat job survives a restart (idkcraft-vewo.8)', () => {
  const { startEpisode } = require('../src/behaviours/flat')
  const job = () => startEpisode(24, 23, 7, 75, 'Owner', { i: 0, n: 13 }, 64)
  it('save/restore round trip parks the square in ctx.flatSaved', () => {
    const ctx = { flat: job() }
    assert.equal(memory.save(botAt(SPAWN_A), ctx, file), true)
    const ctx2 = {}
    assert.equal(memory.restore(botAt(SPAWN_A), ctx2, file).flat, 1)
    assert.deepEqual(ctx2.flatSaved, { cx: 24, cz: 23, r: 7, yTop: 75, level: 64, by: 'Owner' })
    assert.equal(ctx2.flat, undefined, 'not live until the spawn handler resumes it')
    assert.equal(memory.hasFlat(file), true, 'main() skips the wait-for-players')
    memory.save(botAt(SPAWN_A), { flat: null }, file)
    assert.equal(memory.hasFlat(file), false)
    assert.equal(memory.hasFlat(path.join(dir, 'missing.json')), false)
  })
  it('main() join gate: a saved job joins an empty server, a cleared or stale one waits', () => {
    const { joinWaits } = require('../src/index')
    const env = { BOT_MEMORY_FILE: file }
    memory.save(botAt(SPAWN_A), { flat: job() }, file)
    assert.equal(joinWaits(env, 'MemBot', 60000, false), false)
    assert.equal(joinWaits(env, 'MemBot', 0, false), false)
    memory.save(botAt(SPAWN_A), { flat: null }, file) // the 'end' save after finish/stop
    assert.equal(joinWaits(env, 'MemBot', 60000, false), true)
    memory.save(botAt(SPAWN_A), { flat: job() }, file)
    // another world's job: the one join it causes ends in an empty-ctx save that replaces it
    assert.equal(memory.save(botAt(SPAWN_B), {}, file), true)
    assert.equal(joinWaits(env, 'MemBot', 60000, false), true)
  })
  it('a finished (null) or stopped (parked) job is dropped; an untouched ctx keeps it', () => {
    for (const end of [null, { ...job(), parked: true }]) {
      memory.save(botAt(SPAWN_A), { flat: job() }, file)
      memory.save(botAt(SPAWN_A), {}, file) // an unrestored ctx never wipes it
      const kept = {}
      memory.restore(botAt(SPAWN_A), kept, file)
      assert.ok(kept.flatSaved)
      assert.equal(memory.save(botAt(SPAWN_A), { flat: end }, file), true)
      const ctx2 = {}
      memory.restore(botAt(SPAWN_A), ctx2, file)
      assert.equal(ctx2.flatSaved, undefined)
    }
  })
})

it('restores the fun project footprint and cells without transient build state', () => {
  const bot = botAt(SPAWN_A)
  const ctx = {
    funProject: {
      kind: 'project', id: 'test-project', why: 'stall',
      site: { x: 2, y: 64, z: 4, w: 2, d: 3, cost: 1 },
      blueprint: [{ dx: 0, dy: 0, dz: 0, kind: 'block', block: 'oak_sapling' }],
      state: { buildSkip: [0] },
    },
  }
  assert.equal(memory.save(bot, ctx, file), true)
  const restored = {}
  memory.restore(bot, restored, file)
  assert.deepEqual(restored.funProject.site, ctx.funProject.site)
  assert.deepEqual(restored.funProject.blueprint, ctx.funProject.blueprint)
  assert.equal(restored.funProject.why, 'stall')
  assert.equal(restored.funProject.state, undefined)
})

it('farm orders and same-site repairs survive restart, unordered partial builds stay idle', () => {
  const bot = botAt(SPAWN_A)
  const farm = require('../src/behaviours/farmbuild')
  const site = { x: 30, y: 64, z: 20 }
  for (const [farmBuild, allowed] of [
    [{ ordered: true, at: site }, true],
    [{ site, repairing: true }, true],
    [{ site, ordered: false }, false],
  ]) {
    assert.equal(memory.save(bot, { farmBuild }, file), true)
    const ctx = {}
    memory.restore(bot, ctx, file)
    assert.deepEqual(ctx.farmBuild.site || ctx.farmBuild.at, site)
    ctx.castle = { phase: 'complete' }
    assert.equal(farm.feasible({ time: 'day' }, bot, ctx), allowed)
  }
})

it('fleet castle search ignores only abandoned swarm hut reservations and preserves the estate on disk', t => {
  const bot = botAt(SPAWN_A)
  const previous = { BOT_FLEET: process.env.BOT_FLEET, BOT_SWARM_N: process.env.BOT_SWARM_N }
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  process.env.BOT_FLEET = 'MemBot,Peer'
  delete process.env.BOT_SWARM_N
  const path1 = path.join(dir, 'IdkSwarm1.json')
  assert.ok(memory.save(bot, { home: homeAt(157, 65, 67) }, path1))
  const doc = JSON.parse(fs.readFileSync(path1))
  doc.homes = [homeAt(157, 65, 67), { ...homeAt(12, 64, 10), built: true },
    { ...homeAt(24, 64, 10), ownerRequestedBuild: true }]
  fs.writeFileSync(path1, JSON.stringify(doc))
  assert.deepEqual(memory.personalSites(bot).homes.map(h => h.site.x), [12, 24])
  assert.equal(memory.personalSites(bot, true).homes.length, 3)
  assert.deepEqual(JSON.parse(fs.readFileSync(path1)), doc)
  process.env.BOT_FLEET += ',IdkSwarm1'
  assert.equal(memory.personalSites(bot).homes.length, 3)
})
