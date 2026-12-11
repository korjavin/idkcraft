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
const { setup, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')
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
// it answers the first criterion with confidence 0.9 (at a prep wait the table is
// the probe registry in rank order, so that is the top-ranked feasible row).
const fakeJevFetch = async (url, req) => {
  const c = JSON.parse(req.body).questions.action.criteria
  return { ok: true, json: async () => ({ answers: { action: { choice: Object.keys(c)[0], confidence: 0.9 } } }) }
}

// h0lo.20 prep row: the fleet-prep-wait unit scene (fleet-prep-wait.test.js) on the
// ordinary ticker: ground stone retired and a held yard prep blocker. The owner
// stays online (nobody online would class the wait as allowed and skip the round).
function holdAllPrep(w, blocks, chest, reserved, t) {
  const { ctx, bot, item } = w
  const st = ctx.castle
  ctx.gather = { final: 'failed:no-trees', atLogs: 0 }
  const { cells } = require('../src/castle').absPlan(st.site, st.rot, st.blueprintVersion)
  for (const cell of cells) {
    // h0lo.24: retired, as blockCell leaves them; a never-retired until=Infinity hold has no production writer.
    if (cell.dy === 0 && cell.kind === 'stone') st.blocked[`${st.blueprintVersion}:${cell.idx}`] = { tries: 6, until: 0, retired: true, retiredAt: Date.now(), why: 'no safe route' }
  }
  const yard = new Vec3(st.site.x + 27, st.site.y, st.site.z + 5)
  blocks.set(key(yard), chest ? 'chest' : 'grass_block')
  if (reserved) {
    // h0lo.25: prod's 'reserved wall access' — a finished access job's conflict cell on the grass.
    const record = require('../src/fleet-access-record')
    t.mock.method(record, 'snapshot', () => ({ jobs: [], reserved: new Set([key(yard)]), active: new Set(), tail: null }))
    w.yardAt = () => blocks.get(key(yard))
  } else holdPrep(st, yard)
  const pack = [item, { name: 'diamond_sword', count: 1 }, { name: 'diamond_pickaxe', count: 1 }, { name: 'oak_planks', count: 64 }]
  bot.inventory.items = () => pack.filter(s => s.count > 0)
  bot.entity.position = new Vec3(st.site.x + 14.5, st.site.y, st.site.z + 22.5)
  if (!chest) return
  // h0lo.23: a chest with contents on the required prep cell. Items move pack <-> box only.
  const boxes = new Map([[key(yard), [{ name: 'iron_ingot', type: 1, count: 20 }, { name: 'bread', type: 2, count: 5 }]]])
  const take = (name, type, n) => {
    let s = pack.find(p => p.name === name)
    if (!s) pack.push(s = { name, type, count: 0 })
    s.count += n
  }
  bot.inventory.emptySlotCount = () => 30
  bot.openContainer = async b => {
    const k = key(b.position)
    assert.match(blocks.get(k) || '', /chest|barrel/, 'opened a non-container')
    const box = boxes.get(k) || (boxes.set(k, []), boxes.get(k))
    return {
      containerItems: () => box.filter(s => s.count > 0).map(s => ({ ...s })),
      async withdraw(type, _m, n) { const s = box.find(i => i.type === type); s.count -= n; take(s.name, type, n) },
      async deposit(type, _m, n) {
        const s = pack.find(p => p.type === type)
        s.count -= n
        const t = box.find(i => i.type === type)
        if (t) t.count += n; else box.push({ name: s.name, type, count: n })
      },
      close() {},
    }
  }
  const dig = bot.dig
  bot.dig = async b => {
    const k = key(b.position), n = blocks.get(k)
    if (n === 'chest') { assert.equal((boxes.get(k) || []).reduce((a, s) => a + s.count, 0), 0, 'dug a non-empty chest'); boxes.delete(k); take('chest', 99, 1) }
    return dig(b)
  }
  const place = bot.placeBlock.bind(bot)
  bot.equip = async it => { bot.heldItem = it }
  bot.placeBlock = async (ref, face) => {
    if (bot.heldItem?.name !== 'chest') return place(ref, face)
    const p = ref.position.plus(face)
    bot.heldItem.count--
    blocks.set(key(p), 'chest')
    bot.placed.push(p)
  }
  w.chestItems = () => [...boxes.values()].flat().filter(s => s.type === 1 || s.type === 2).reduce((a, s) => a + s.count, 0)
  w.chestAt = () => blocks.get(key(yard))
}

// lighthouse (h0lo.67): build lighthouse 24 on flat. prep: the held-prep scene on flat; prep-chest: a full chest on the held cell; prep-reserved: grass on a finished access conflict cell
const ROWS = [...Object.keys(profiles), 'prep', 'prep-chest', 'prep-reserved', 'lighthouse']

async function run(t, profile, jev) {
  const { client, blocks } = setup(t)
  const held = profile.startsWith('prep')
  const terrain = profiles[held || profile === 'lighthouse' ? 'flat' : profile]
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
  if (held) bot.players[owner].entity.yaw = Math.PI
  w.say(profile === 'lighthouse' ? 'build lighthouse 24' : held ? 'build castle 80' : 'build castle 10')
  for (let n = 0; n < 40 && !ctx.castle; n++) { await w.tickSearch(); now += 1000 }
  if (held && ctx.castle) holdAllPrep(w, blocks, profile === 'prep-chest', profile === 'prep-reserved', t)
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
  const prepRounds = logs.filter(l => /^stall decide goal=wait:fleet-prep-wait /.test(l))
  return { idle, placed: bot.placed.length, castle: !!ctx.castle, jevDecides, prepRounds, items: w.chestItems?.(), yard: w.chestAt?.() || w.yardAt?.(), logs }
}

for (const profile of ROWS) {
  test(`no-stall matrix: ${profile}`, async t => {
    const r = await run(t, profile)
    results[profile] = { idle: r.idle, placed: r.placed }
    process.stdout.write(`# matrix ${profile}: idle=${JSON.stringify(r.idle)} placed=${r.placed}\n`)
    assert.ok(r.castle, `fixture error: ${profile} never got a castle site`)
    if (profile === 'prep-chest') {
      // h0lo.23: never lose items; the chest leaves the cell, is re-placed and refilled, with a ledger line.
      assert.equal(r.items, 25, 'prep-chest: items lost')
      assert.notEqual(r.yard, 'chest', 'prep-chest: the chest still holds the prep cell')
      assert.ok(r.logs.some(l => /^castle restore ledger chest from=.* to=.* stacks=2 refilled=yes/.test(l)), 'prep-chest: no restore ledger line')
    }
    if (profile === 'prep-reserved') {
      // h0lo.25: the reserved grass is dug (with a ledger line), and the wait never runs past its bound.
      assert.notEqual(r.yard, 'grass_block', 'prep-reserved: the reserved grass still holds the prep cell')
      assert.ok(r.logs.some(l => /^castle restore ledger reserved-access /.test(l)), 'prep-reserved: no ledger line')
      assert.ok((r.idle['fleet-prep-wait'] || 0) <= 60, `prep-reserved: fleet-prep-wait ${r.idle['fleet-prep-wait']}s > 60s`)
    }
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

// h0lo.20: the same rows with a keyed (fake) JEV. Only the prep row reaches
// fleet-prep-wait; there the keyed round must run over the probe rows (a pick
// by=jev|only, or no-option with no paid call when none is feasible) and may not
// idle longer at the wait than the keyless baseline.
let jevDecides = 0
for (const profile of ROWS) {
  test(`no-stall matrix jev: ${profile}`, async t => {
    const r = await run(t, profile, true)
    jevDecides += r.jevDecides
    process.stdout.write(`# matrix-jev ${profile}: idle=${JSON.stringify(r.idle)} placed=${r.placed} jev=${r.jevDecides} prepRounds=${r.prepRounds.length}\n`)
    assert.ok(r.castle, `fixture error: ${profile} never got a castle site`)
    if (profile !== 'prep' || process.env.GOLDEN_UPDATE) return
    assert.ok(r.prepRounds.length > 0, 'prep: no keyed round at the fleet prep wait')
    // h0lo.22: the held prep cell is a feasible clear-blocker row, so the keyed round picks it.
    for (const l of r.prepRounds) assert.match(l, / by=(jev|only) choice=clear-blocker /)
    const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).prep.idle['fleet-prep-wait']
    assert.ok((r.idle['fleet-prep-wait'] || 0) <= base, `prep: jev fleet-prep-wait ${r.idle['fleet-prep-wait']}s > keyless ${base}s`)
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
  if (total(base) && Object.keys(results).length === ROWS.length) {
    assert.ok(total(results) > 0, 'no idle lines on any profile (meter silent?)')
  }
})

test.after(() => {
  if (process.env.GOLDEN_UPDATE && Object.keys(results).length === ROWS.length) {
    fs.writeFileSync(BASELINE, JSON.stringify(results, null, 2) + '\n')
  }
})
