'use strict'

// idkcraft-h0lo.8: relocate-stance moves a worker whose walk component has no
// stance to another side of the site, without digging or placing on the way.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const castle = require('../src/behaviours/castle')
const blueprint = require('../src/castle')
const probes = require('../src/option-probes')
const { setup, names, owner, key, holdPrep } = require('./fixtures/fleet-castle')

const row = () => probes.rows('access').find(r => r.id === 'relocate-stance')

function site(t) {
  const { client, blocks } = setup(t)
  const c = client(names[0])
  c.bot.players[owner].entity.yaw = Math.PI
  c.say('build castle 80')
  const { bot, ctx } = c
  const st = ctx.castle
  const put = (p, name) => { holdPrep(st, p, name !== 'air'); blocks.set(key(p), name) }
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  // One held prep blocker keeps the fleet at its prep wait.
  put(blueprint.absPlan(st.site, st.rot, st.blueprintVersion).cells.filter(x => x.kind === 'stone' && x.y === st.site.y).at(-1), 'chest')
  bot.entity.onGround = true
  bot.pathfinder.movements = { canDig: true, allow1by1towers: true }
  ctx.body.owner = 'work'
  ctx.step = 'castle'
  const stand = p => { bot.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5) }
  const lines = []
  t.mock.method(console, 'log', l => lines.push(String(l)))
  return { c, bot, ctx, st, put, blocks, w, d, stand, lines, peek: () => castle.peek(bot, st, Date.now(), ctx) }
}

// A sealed shaft west of the footprint: the worker's component is one cell
// that sees no course top, while the plain above it rings the site.
function shaft(t) {
  const s = site(t)
  const { st, put, stand } = s
  const bottom = new Vec3(st.site.x - 2, st.site.y - 3, st.site.z + 4)
  for (let y = bottom.y; y < st.site.y; y++) put(new Vec3(bottom.x, y, bottom.z), 'air')
  put(bottom.offset(0, -1, 0), 'stone')
  stand(bottom)
  return { ...s, bottom }
}

test('mountain: below a step the probe is feasible, the no-edit walk reaches the upper side, and the recheck finds placement work', t => {
  const { c, bot, ctx, st, stand, lines, peek, bottom } = shaft(t)
  const choice = peek()
  assert.equal(choice.independent?.gate, 'no connected stance with a clear support face', JSON.stringify({ ...choice, cells: undefined, access: undefined, policy: undefined, hooks: undefined }))
  const v = row().probe(bot, ctx)
  assert.equal(v.feasible, true, v.why)
  assert.ok(v.gain > 0 && v.cost > 0)
  assert.ok(choice.relocate.to.y >= st.site.y, 'the upper side')
  assert.ok(!ctx.castlePrep.stoneWalkArea.visited.has(key(choice.relocate.to)))
  castle(bot, ctx)
  const walk = ctx.fleetCastleWalk
  assert.ok(walk?.relocate, st.status)
  assert.equal(key(walk.goal), key(choice.relocate.to))
  assert.equal(bot.pathfinder.movements.canDig, false, 'no-edit walk')
  assert.ok(lines.some(l => new RegExp(`^castle relocate-stance start side=${walk.relocate} component=1 gain=\\d+ cost=\\d+$`).test(l)), lines.join('\n'))
  assert.ok(lines.every(l => !/relocate.*-?\d+,-?\d+,-?\d+/.test(l)), 'no coordinates')
  castle(bot, ctx) // still walking
  assert.equal(ctx.fleetCastleWalk, walk)
  stand(walk.goal)
  bot.pathfinder.isMoving = () => false
  castle(bot, ctx)
  assert.ok(lines.some(l => l === `castle relocate-stance arrived side=${walk.relocate}`), lines.join('\n'))
  const after = peek()
  assert.ok(after.independent?.cell, 'placement work from the new side: ' + after.independent?.gate)
  assert.equal(row().probe(bot, ctx).why, 'work-here')
  assert.ok(ctx.castleRelocate.tried.has(walk.relocate), 'found work does not wipe tried (h0lo.17)')
  assert.deepEqual(bot.placed.filter(p => p.distanceTo(bottom) < 3), [])
  void c
})

test('water: no candidate stands in or over water', t => {
  const { bot, ctx, st, put, w, d, peek } = shaft(t)
  // Flood the whole ring around the footprint.
  for (let x = st.site.x - 4; x <= st.site.x + w + 3; x++) for (let z = st.site.z - 4; z <= st.site.z + d + 3; z++) {
    if (x >= st.site.x && x < st.site.x + w && z >= st.site.z && z < st.site.z + d) continue
    if (x === st.site.x - 2 && z === st.site.z + 4) continue
    put(new Vec3(x, st.site.y - 1, z), 'water')
  }
  const choice = peek()
  assert.equal(choice.independent?.gate, 'no connected stance with a clear support face')
  assert.ok(!choice.relocate, JSON.stringify(choice.relocate?.to))
  assert.deepEqual(row().probe(bot, ctx), { feasible: false, why: 'no-candidate' })
})

test('a side that gave nothing is not offered again in the same episode', t => {
  const { bot, ctx, stand, peek, bottom } = shaft(t)
  const first = peek().relocate
  castle(bot, ctx)
  assert.equal(ctx.fleetCastleWalk?.relocate, first.side)
  // The walk ends without reaching new work (back in the shaft): the side is spent.
  stand(bottom)
  bot.pathfinder.goal = null
  castle(bot, ctx)
  const next = peek().relocate
  assert.ok(!next || next.side !== first.side, `offered ${first.side} again`)
  assert.ok(ctx.castleRelocate.tried.has(first.side))
})

test('flat site with work available: the row is infeasible with why=work-here', t => {
  const { bot, ctx, st, stand, peek } = site(t)
  stand(new Vec3(st.site.x - 1, st.site.y, st.site.z + 4))
  const choice = peek()
  assert.ok(choice.waiting && choice.independent?.cell, 'waiting at prep with structure work here')
  assert.ok(!choice.relocate)
  assert.deepEqual(row().probe(bot, ctx), { feasible: false, why: 'work-here' })
})

// idkcraft-h0lo.17 cause 1: the landing is the standable cell nearest the bot's
// level, never a wall/scaffold top a no-edit walk cannot climb (prod: 18/36 noPath).
test('h0lo.17 landing: scaffold tops around the ring are not chosen over ground cells', t => {
  const { st, put, w, d, peek } = shaft(t)
  // A scaffold deck two blocks up over the whole ring: both the ground and the deck top are standable.
  for (let x = st.site.x - 4; x <= st.site.x + w + 3; x++) for (let z = st.site.z - 4; z <= st.site.z + d + 3; z++) {
    if (x >= st.site.x && x < st.site.x + w && z >= st.site.z && z < st.site.z + d) continue
    if (x === st.site.x - 2 && z === st.site.z + 4) continue
    put(new Vec3(x, st.site.y + 2, z), 'cobblestone')
  }
  const r = peek().relocate
  assert.ok(r?.to, 'a ground landing exists')
  assert.ok(r.to.y < st.site.y + 3, `landed on a pillar top y=${r.to.y - st.site.y}`)
})

// cause 2: a flickering independent candidate stops the walk but keeps tried,
// so the next relocate does not re-pick the same side (prod: bot3 side=n x24).
test('h0lo.17 flicker: work-found stop logs its reason and keeps the side spent', t => {
  const { bot, ctx, st, stand, peek, bottom, lines } = shaft(t)
  const first = peek().relocate
  castle(bot, ctx)
  assert.equal(ctx.fleetCastleWalk?.relocate, first.side)
  stand(new Vec3(st.site.x - 1, st.site.y, st.site.z + 4)) // the candidate appears
  castle(bot, ctx)
  assert.ok(lines.some(l => l === `castle relocate-stance stopped reason=work-found side=${first.side}`), lines.join('\n'))
  stand(bottom) // ...and is gone again
  bot.pathfinder.goal = null
  assert.ok(ctx.castleRelocate.tried.has(first.side))
  const next = peek().relocate
  assert.ok(!next || next.side !== first.side, `re-picked ${first.side}`)
})

// cause 3: a side whose only landing has no stance with a clear support face is
// never walked (prod: bot4 arrived and relocated again at once).
test('h0lo.17 arrival: a landing without a clear-support stance is not offered', t => {
  const { st, put, w, d, peek } = shaft(t)
  for (let x = st.site.x - 4; x <= st.site.x + w + 3; x++) for (let z = st.site.z - 4; z <= st.site.z + d + 3; z++) {
    if (x >= st.site.x && x < st.site.x + w && z >= st.site.z && z < st.site.z + d) continue
    if (x === st.site.x - 2 && z === st.site.z + 4) continue
    put(new Vec3(x, st.site.y - 1, z), 'water')
  }
  const pit = new Vec3(st.site.x + w + 1, st.site.y - 3, st.site.z + 4) // a sealed pit on the far side
  for (let y = pit.y; y < st.site.y; y++) put(new Vec3(pit.x, y, pit.z), 'air')
  put(pit.offset(0, -1, 0), 'stone')
  const r = peek().relocate
  assert.ok(!r || r.to.x !== pit.x || r.to.z !== pit.z, 'offered the sealed pit')
})

test('h0lo.17 stop reasons: noPath is named on the stop line', t => {
  const { bot, ctx, peek, lines } = shaft(t)
  const first = peek().relocate
  castle(bot, ctx)
  ctx.fleetCastleWalk.since -= 2000
  bot.pathfinder.isMoving = () => false
  ctx.lastPathStatus = 'noPath'
  castle(bot, ctx)
  assert.ok(lines.some(l => l === `castle relocate-stance stopped reason=noPath side=${first.side}`), lines.join('\n'))
})

test('peer-held wall cleanup permits a no-edit relocation until descent becomes available', t => {
  const { bot, ctx, peek } = shaft(t)
  const record = require('../src/fleet-access-record')
  const wall = require('../src/fleet-wall-access')
  const snapshot = record.snapshot
  const job = { owner: bot.username, mode: 'clean' }
  t.mock.method(record, 'snapshot', (...args) => ({ ...snapshot(...args), jobs: [job] }))
  t.mock.method(wall, 'depends', () => true)
  let descent = null
  t.mock.method(wall, 'descentStand', () => descent)
  assert.ok(peek().relocate?.to)
  castle(bot, ctx)
  const walk = ctx.fleetCastleWalk
  assert.ok(walk?.relocate)
  castle(bot, ctx)
  assert.equal(ctx.fleetCastleWalk, walk)
  descent = bot.entity.position
  t.mock.method(wall, 'tick', () => true)
  castle(bot, ctx)
  assert.notEqual(ctx.fleetCastleWalk, walk)
  assert.ok(!peek().relocate)
  descent = null
  job.mode = 'use'
  assert.ok(!peek().relocate)
})
