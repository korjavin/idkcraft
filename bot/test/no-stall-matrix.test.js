'use strict'

// h0lo.2: terrain matrix with an idle-seconds ratchet. One funded fleet
// worker starts a castle order on each terrain, the ordinary ticker runs for
// 10 simulated minutes, and the h0lo.1 idle lines are summed by reason.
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
const { planner } = require('../src/brain')

const BASELINE = path.join(__dirname, 'no-stall-baseline.json')
const TICKS = 600 // 10 simulated minutes at the 1 s tick
const results = {}

// Nearest dry standable cell in the target column (±6) and its 8 neighbours,
// the requested cell first.
const ring = [0, -1, 1]
function landing(name, t) {
  for (let dy = 0; dy <= 6; dy++) {
    for (const y of [t.y - dy, t.y + dy]) {
      for (const dx of ring) {
        for (const dz of ring) {
          if (standable(name, t.x + dx, y, t.z + dz)) return new Vec3(t.x + dx, y, t.z + dz)
        }
      }
    }
  }
  return null
}

// h0lo.20: a deterministic fake JEV behind the real planner (no network, no key):
// it answers the first criterion with confidence 0.9.
const fakeJevFetch = async (url, req) => {
  const c = JSON.parse(req.body).questions.action.criteria
  return { ok: true, json: async () => ({ answers: { action: { choice: Object.keys(c)[0], confidence: 0.9 } } }) }
}

async function run(t, profile, jev) {
  const { client, blocks } = setup(t)
  const terrain = profiles[profile]
  const name = (x, y, z) => blocks.get(`${x},${y},${z}`) || terrain(x, y, z) // the fixture key, inlined: hot path
  const w = client(names[0])
  const { bot, ctx, ticker } = w
  if (jev) ctx.brain = { ...ctx.brain, planner: 'jev', ...planner('fake', fakeJevFetch) }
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
    // A block-reach goal (g.pos) stands beside the block, as in the fleet-castle fixture.
    const p = g?.pos ? { x: g.pos.x + 1, y: g.pos.y, z: g.pos.z }
      : g && Number.isFinite(g.x) && Number.isFinite(g.z) ? { x: g.x, y: g.y ?? bot.entity.position.y, z: g.z } : null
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
  if (process.env.MATRIX_LOG) fs.writeFileSync(path.join(process.env.MATRIX_LOG, `${profile}${jev ? '-jev' : ''}.log`), logs.join('\n'))
  const jevDecides = logs.filter(l => /^stall decide .* by=jev /.test(l)).length
  return { idle, placed: bot.placed.length, castle: !!ctx.castle, jevDecides }
}

for (const profile of Object.keys(profiles)) {
  test(`no-stall matrix: ${profile}`, async t => {
    const r = await run(t, profile)
    results[profile] = { idle: r.idle, placed: r.placed }
    process.stdout.write(`# matrix ${profile}: idle=${JSON.stringify(r.idle)} placed=${r.placed}\n`)
    assert.ok(r.castle, `fixture error: ${profile} never got a castle site`)
    if (process.env.GOLDEN_UPDATE) return
    const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))[profile]
    assert.ok(base, `${profile}: no baseline row`)
    for (const [reason, secs] of Object.entries(r.idle)) {
      assert.ok(reason in base.idle, `${profile}: undeclared idle reason ${reason} (${secs}s)`)
      assert.ok(secs <= base.idle[reason], `${profile}: idle ${reason} ${secs}s > baseline ${base.idle[reason]}s`)
    }
    // Moving without building resets the idle clock, so progress is ratcheted too.
    assert.ok(r.placed >= base.placed, `${profile}: placed ${r.placed} < baseline ${base.placed}`)
    // One-way: improvements pass untouched so parallel PRs never collide on the baseline.
    const better = Object.entries(base.idle).some(([k, s]) => (r.idle[k] || 0) < s) || r.placed > base.placed
    if (better) process.stdout.write(`# matrix ${profile}: baseline can be tightened (GOLDEN_UPDATE=1)\n`)
  })
}

// h0lo.20: the same runs with a keyed (fake) JEV, reported only. A single bot
// never reaches fleet-prep-wait here (the prep-row chooser is unit-tested in
// wait-fallback/fleet-prep-wait), so this guards only that the keyed path runs.
let jevDecides = 0
for (const profile of Object.keys(profiles)) {
  test(`no-stall matrix jev: ${profile}`, async t => {
    const r = await run(t, profile, true)
    jevDecides += r.jevDecides
    process.stdout.write(`# matrix-jev ${profile}: idle=${JSON.stringify(r.idle)} placed=${r.placed} jev=${r.jevDecides}\n`)
    assert.ok(r.castle, `fixture error: ${profile} never got a castle site`)
  })
}
test('no-stall matrix jev: the keyed chooser decides', () => {
  assert.ok(jevDecides > 0, 'no stall decide by=jev line on any profile (fake JEV not wired?)')
})

// A silent meter would pass every limit above: the matrix as a whole must still log idle
// while the baseline declares any (an all-zero matrix means the epic is done).
test('no-stall matrix: the idle meter reports', () => {
  if (process.env.GOLDEN_UPDATE) return
  const total = rows => Object.values(rows).reduce((n, row) => n + Object.values(row.idle).reduce((a, b) => a + b, 0), 0)
  const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
  if (total(base) && Object.keys(results).length === Object.keys(profiles).length) {
    assert.ok(total(results) > 0, 'no idle lines on any profile (meter silent?)')
  }
})

test.after(() => {
  if (process.env.GOLDEN_UPDATE && Object.keys(results).length === Object.keys(profiles).length) {
    fs.writeFileSync(BASELINE, JSON.stringify(results, null, 2) + '\n')
  }
})
