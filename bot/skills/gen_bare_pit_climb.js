/* skill {"name":"gen_bare_pit_climb","description":"climb: in a pit with a water bucket, no pickaxe or blocks, a ledge in the wall within reach — pour one bucket on the wall below the ledge, swim up the fall, scoop it back","kind":"recover","body":"any","verb":"swimming out of the pit","verifiedBy":{"scenario":"water-climb","verdict":"baseline: 1/1 ok, 0 improved, 0 regressed, 0 env (stuck-baseline-v2.json) | micro-run: exit 0 in 67s","sha":"4fcc8784","body":"baritone"},"bead":"idkcraft-vf8e.13"} */

function feasible(facts) {
  return facts.bucket >= 1 && facts.goalDy >= 2 && !facts.pickaxe && facts.scaffold === 0 && !facts.lavaNear
}

var REACH = 4.4
var PLAN_REACH = 4.2

function isAir(b) { return !!b && (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') }
function isOpen(b) { return !!b && !b.solid && b.name !== 'water' && b.name !== 'lava' }
function isWater(b) { return !!b && (b.name === 'water' || b.name === 'bubble_column') }
function eyeDist(p, c) { return Math.hypot(c.px + 0.5 - p.x, c.ly + 0.5 - (p.y + 1.62), c.pz + 0.5 - p.z) }

function scan(bot, st) {
  var p = bot.pos()
  var fx = Math.floor(p.x), fy = Math.floor(p.y + 0.2), fz = Math.floor(p.z)
  var dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  var best = null
  for (var dx = -3; dx <= 3; dx++) for (var dz = -3; dz <= 3; dz++) for (var ly = fy + 2; ly <= fy + 6; ly++) {
    var reach = Math.abs(ly + 0.5 - (fy + 1.62))
    if (reach > PLAN_REACH) continue
    var lx = fx + dx, lz = fz + dz
    var L = bot.blockAt(lx, ly, lz)
    if (!L || !L.solid) continue
    if (!isOpen(bot.blockAt(lx, ly + 1, lz)) || !isOpen(bot.blockAt(lx, ly + 2, lz))) continue
    for (var i = 0; i < 4; i++) {
      var px = lx + dirs[i][0], pz = lz + dirs[i][1]
      var key = px + ',' + ly + ',' + pz
      if (st.bad[key]) continue
      var floor = bot.blockAt(px, fy - 1, pz)
      if (!floor || !floor.solid) continue
      var ok = true
      for (var y = fy; y <= ly; y++) { if (!isAir(bot.blockAt(px, y, pz))) { ok = false; break } }
      if (!ok) continue
      var bd = Math.hypot(px + 0.5 - p.x, pz + 0.5 - p.z)
      if (bd > 4.5) continue
      var score = reach + 0.3 * bd - 0.05 * (ly - fy)
      if (!best || score < best.score) best = { px: px, pz: pz, ly: ly, lx: lx, lz: lz, fy: fy, key: key, score: score }
    }
  }
  return best
}

function ban(st) { if (st.c) st.bad[st.c.key] = true; st.nbad = (st.nbad || 0) + 1; st.ph = 'scan' }

function release(bot) {
  bot.control('forward', false); bot.control('jump', false); bot.control('sprint', false); bot.control('sneak', false)
  bot.stop()
}

function isUp(bot, p, c) {
  if (p.y < c.ly + 0.9) return false
  if (p.onGround) return true
  var b = bot.blockAt(Math.floor(p.x), Math.floor(p.y - 0.2), Math.floor(p.z))
  return !!b && b.solid
}

function onLedge(p, c) {
  return c.lx !== undefined && Math.floor(p.x) === c.lx && Math.floor(p.z) === c.lz && p.y >= c.ly + 0.9
}

function walkPit(bot, x, y, z, n) {
  if (n <= 4) { bot.goto(x, y, z, 0); return }
  var p = bot.pos()
  bot.stop()
  bot.lookAt(x, p.y + 1.6, z)
  bot.control('forward', Math.hypot(x - p.x, z - p.z) > 0.25)
}

function toScoop(bot, st) { release(bot); st.ph = 'scoop'; st.t = 0; st.ap = 0 }

function finish(bot, st, p) {
  release(bot)
  if (st.misplaced) return 'failed:pour-misplaced'
  if (p.y >= st.c.ly + 0.5) return 'done'
  if (st.n <= 24 && !st.retried) {
    st.retried = true; st.poured = false; st.up = false; st.tries = 0; st.denyAt = null; st.still = 0
    st.ph = 'move'; st.t = 0; st.repos = 0
    return 'running'
  }
  return 'failed:swim-short'
}

function markDeny(st, p) { st.denyAt = { x: p.x, y: p.y, z: p.z }; st.denyN = st.n; st.ap = 0 }

function scoop(bot, st, p) {
  var c = st.c
  if (bot.count('water_bucket') >= st.wb0) return finish(bot, st, p)
  if (st.n >= 58 || st.t > 16 || st.tries >= 6) { release(bot); return 'failed:scoop-failed' }
  var moved = !st.denyAt || Math.hypot(p.x - st.denyAt.x, p.y - st.denyAt.y, p.z - st.denyAt.z) > 0.3
  // a transient obstruction clears on its own: retry the actual use in place, bounded
  var waited = !moved && (st.n - (st.denyN || 0)) >= 2 && (st.still || 0) < 3
  if (eyeDist(p, c) <= REACH && (moved || waited)) {
    release(bot)
    if (bot.status().busy) return 'running'
    var k = bot.use(c.px, c.ly, c.pz)
    if (k === 'started') { if (!moved) st.still = (st.still || 0) + 1; st.tries++; st.ph = 'scoopwait'; st.t2 = 0; return 'running' }
    if (k === 'busy') return 'running'
    if (k === 'denied:not-a-bucket') {
      var e = bot.equip('bucket', 'hand')
      if (e.indexOf('denied') === 0) return 'failed:equip-bucket-denied'
      return 'running'
    }
    if (!moved) st.still = (st.still || 0) + 1
    st.tries++; markDeny(st, p)
    return 'running'
  }
  st.ap = (st.ap || 0) + 1
  var wet = isWater(bot.blockAt(Math.floor(p.x), Math.floor(p.y + 0.2), Math.floor(p.z)))
  if (wet && p.y < c.ly) {
    bot.stop(); bot.control('forward', false); bot.control('jump', true)
    return 'running'
  }
  if (p.y >= c.ly + 0.5 && !(st.tries >= 3 && st.n < 50)) {
    // goal already satisfied: hold still and let the in-place retry fire, no re-issue
    if (onLedge(p, c)) { release(bot); return 'running' }
    bot.goto(c.lx + 0.5, c.ly + 1, c.lz + 0.5, 0)
  } else walkPit(bot, c.px + 0.5, c.fy, c.pz + 0.5, st.ap)
  return 'running'
}

function run(bot, st) {
  if (!st.ph) { st.ph = 'scan'; st.bad = {}; st.wb0 = bot.count('water_bucket'); st.nbad = 0; st.n = 0; st.tries = 0; st.still = 0 }
  st.n++
  var p = bot.pos()
  var s = bot.status()
  var c = st.c
  if (st.poured && st.ph !== 'scoop' && st.ph !== 'scoopwait' && st.n >= 42) toScoop(bot, st)
  if (!st.poured && st.n > 30 && st.ph !== 'pourwait') { release(bot); return 'failed:no-reachable-notch' }
  if (st.ph === 'scan') {
    if (st.nbad > 8) return 'failed:no-reachable-notch'
    if (st.wb0 < 1 || bot.count('water_bucket') < st.wb0) return 'failed:no-water-bucket'
    st.c = scan(bot, st)
    if (!st.c) return 'failed:no-notch'
    st.ph = 'move'; st.t = 0; st.repos = 0
    return 'running'
  }
  if (st.ph === 'move') {
    st.t++
    var inCol = Math.floor(p.x) === c.px && Math.floor(p.z) === c.pz
    if (inCol && p.onGround && eyeDist(p, c) <= REACH) { release(bot); st.ph = 'equip'; return 'running' }
    if (st.t > 10) { release(bot); ban(st); return 'running' }
    if (inCol) { release(bot); return 'running' }
    walkPit(bot, c.px + 0.5, c.fy, c.pz + 0.5, st.t)
    return 'running'
  }
  if (st.ph === 'equip') {
    if (s.busy) return 'running'
    var r = bot.equip('water_bucket', 'hand')
    if (r.indexOf('denied') === 0) return 'failed:equip-denied'
    st.ph = 'pour'; st.t = 0
    return 'running'
  }
  if (st.ph === 'pour') {
    if (s.busy) return 'running'
    st.t++
    if (eyeDist(p, c) > REACH) {
      st.repos++
      if (st.repos > 2) ban(st); else { st.ph = 'move'; st.t = 0 }
      return 'running'
    }
    var u = bot.use(c.px, c.ly, c.pz)
    if (u === 'started') { st.ph = 'pourwait'; st.t = 0; return 'running' }
    if (u === 'busy' && st.t < 5) return 'running'
    ban(st)
    return 'running'
  }
  if (st.ph === 'pourwait') {
    if (s.busy) return 'running'
    st.t++
    var lost = bot.count('water_bucket') < st.wb0
    var w = bot.blockAt(c.px, c.ly, c.pz)
    if (w && w.name === 'water' && lost) { st.poured = true; st.ph = 'swim'; st.t = 0; st.eq2 = false; st.g = 0; return 'running' }
    if (st.t > 3) {
      if (!lost) { ban(st); return 'running' }
      st.poured = true; st.misplaced = true
      var near = bot.findBlocks(['water'], 6, 16), bestW = null
      for (var i = 0; i < near.length; i++) {
        var cand = { px: near[i].x, ly: near[i].y, pz: near[i].z, lx: c.lx, lz: c.lz, fy: c.fy, key: c.key }
        var d = eyeDist(p, cand)
        if (d <= REACH && (!bestW || d < bestW.d)) { bestW = cand; bestW.d = d }
      }
      if (!bestW) return 'failed:pour-misplaced'
      st.c = bestW; toScoop(bot, st)
    }
    return 'running'
  }
  if (st.ph === 'swim') {
    st.t++
    if (!st.eq2 && !s.busy) { if (bot.equip('bucket', 'hand') !== 'busy') st.eq2 = true }
    if (isUp(bot, p, c)) { release(bot); st.up = true; toScoop(bot, st); st.t = 1; return scoop(bot, st, p) }
    if (st.t > 20) { toScoop(bot, st); return 'running' }
    if (p.y < c.ly - 0.6) {
      if (st.gl) { bot.stop(); st.gl = false }
      var off = Math.hypot(c.px + 0.5 - p.x, c.pz + 0.5 - p.z)
      bot.lookAt(c.px + 0.5, p.y + 1.6, c.pz + 0.5)
      bot.control('forward', off > 0.35)
      bot.control('jump', true)
      return 'running'
    }
    st.g++
    if (st.g % 4 !== 0) {
      bot.control('forward', false); bot.control('jump', false)
      bot.goto(c.lx + 0.5, c.ly + 1, c.lz + 0.5, 0); st.gl = true
      return 'running'
    }
    bot.stop(); st.gl = false
    bot.lookAt(c.lx + 0.5, c.ly + 1.6, c.lz + 0.5)
    bot.control('sprint', false)
    bot.control('forward', true)
    bot.control('jump', true)
    return 'running'
  }
  if (st.ph === 'scoop') {
    st.t++
    return scoop(bot, st, p)
  }
  if (st.ph === 'scoopwait') {
    if (bot.count('water_bucket') >= st.wb0) return finish(bot, st, p)
    if (st.n >= 58) { release(bot); return 'failed:scoop-failed' }
    if (s.busy) return 'running'
    st.t2++
    if (st.t2 > 2) {
      if (st.tries >= 2) markDeny(st, p)
      st.ph = 'scoop'
    }
    return 'running'
  }
  return 'failed:bad-phase'
}
