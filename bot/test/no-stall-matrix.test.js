'use strict'

// h0lo.2: terrain matrix with an idle-seconds ratchet. One funded fleet
// worker starts a castle order on each terrain, the ordinary ticker runs for
// 5 simulated minutes (see TICKS), and the h0lo.1 idle lines are summed by reason.
// Ratchet: no profile may idle longer for a reason than no-stall-baseline.json
// allows, nor idle for a reason the baseline does not declare.
// GOLDEN_UPDATE=1 rewrites the baseline with today's numbers.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Vec3 = require('vec3')
const { setup, names, owner, key } = require('./fixtures/fleet-castle')
const { profiles, solid, standable } = require('./fixtures/terrain')

const BASELINE = path.join(__dirname, 'no-stall-baseline.json')
// shortcut: 5 simulated minutes (not 10) keeps the file under ~20 s in the
// fast suite; the forest stall dominates. Raise once the stall gates are cheaper.
const TICKS = 300
const results = {}

// Nearest dry standable cell in the target column (±6) and its 8 neighbours.
function landing(name, t) {
  for (let dy = 0; dy <= 6; dy++) {
    for (const y of [t.y - dy, t.y + dy]) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (standable(name, t.x + dx, y, t.z + dz)) return new Vec3(t.x + dx, y, t.z + dz)
        }
      }
    }
  }
  return null
}

async function run(t, profile) {
  const { client, blocks } = setup(t)
  const terrain = profiles[profile]
  const name = (x, y, z) => blocks.get(`${x},${y},${z}`) || terrain(x, y, z) // the fixture key, inlined: hot path
  const w = client(names[0])
  const { bot, ctx, ticker } = w
  let now = 1_800_000_000_000 // fixed epoch and seeded random: deterministic runs
  let seed = 1
  t.mock.method(Math, 'random', () => (seed = (seed * 16807) % 2147483647) / 2147483647)
  t.mock.method(Date, 'now', () => now)
  const logs = []
  t.mock.method(console, 'log', s => logs.push(String(s)))
  // Memoized reads keep the 10-minute run fast; any world write clears the memo.
  const memo = new Map()
  const set = blocks.set.bind(blocks)
  blocks.set = (k, v) => { memo.clear(); return set(k, v) }
  bot.blockAt = p => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    const k = `${x},${y},${z}`
    let b = memo.get(k)
    if (!b) {
      const n = name(x, y, z)
      memo.set(k, b = { name: n, position: new Vec3(x, y, z), boundingBox: solid(n) ? 'block' : 'empty' })
    }
    return b
  }
  bot.dig = async b => { blocks.set(key(b.position), 'air') }
  const start = landing(name, { x: 2, y: 64, z: 2 })
  if (!start) assert.fail(`fixture error: ${profile} has no standable start cell`)
  bot.entity.position = start.offset(0.5, 0, 0.5)
  bot.entity.onGround = true
  bot.players[owner].entity.position = landing(name, { x: 0, y: 64, z: 0 }) || start
  // Modeled walking: a goal moves the body to the nearest dry standable cell, or is refused.
  bot.pathfinder.setGoal = function (g) {
    this.goal = g
    const p = g?.pos || (g && Number.isFinite(g.x) && Number.isFinite(g.z) ? { x: g.x, y: g.y ?? bot.entity.position.y, z: g.z } : null)
    const to = p && landing(name, { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
    if (to) bot.entity.position = to.offset(0.5, 0, 0.5)
  }
  w.say('build castle 10')
  for (let n = 0; n < 40 && !ctx.castle; n++) { await w.tickSearch(); now += 1000 }
  for (let i = 0; i < TICKS; i++) {
    w.activate()
    await ticker.tick()
    await new Promise(resolve => setImmediate(resolve))
    now += 1000
  }
  // Close the open episode so its seconds are counted.
  bot.entity.position = bot.entity.position.offset(5, 0, 0)
  await ticker.tick()
  const idle = {}
  for (const l of logs) {
    const m = /^idle bot=\S+ reason=(\S+) secs=(\d+) /.exec(l)
    if (m) idle[m[1]] = (idle[m[1]] || 0) + +m[2]
  }
  return { idle, placed: bot.placed.length, castle: !!ctx.castle }
}

for (const profile of Object.keys(profiles)) {
  test(`no-stall matrix: ${profile}`, async t => {
    const r = await run(t, profile)
    results[profile] = r.idle
    process.stdout.write(`# matrix ${profile}: idle=${JSON.stringify(r.idle)} placed=${r.placed}\n`)
    assert.ok(r.castle, `fixture error: ${profile} never got a castle site`)
    if (process.env.GOLDEN_UPDATE) return
    const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))[profile] || {}
    for (const [reason, secs] of Object.entries(r.idle)) {
      assert.ok(reason in base, `${profile}: undeclared idle reason ${reason} (${secs}s)`)
      assert.ok(secs <= base[reason], `${profile}: idle ${reason} ${secs}s > baseline ${base[reason]}s`)
    }
  })
}

test.after(() => {
  if (process.env.GOLDEN_UPDATE && Object.keys(results).length === Object.keys(profiles).length) {
    fs.writeFileSync(BASELINE, JSON.stringify(results, null, 2) + '\n')
  }
})
