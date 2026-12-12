'use strict'

// Basin detector (idkcraft-mhv0.3): finds old pits and craters near own
// anchors and feeds the scar ledger (scars.js) as cause=basin.
// Priority-flood over a ground heightmap: a column's spill level is the
// lowest rim on its way to the box edge; a basin = connected columns whose
// spill is above their ground. Hillsides, ravines and valleys drain to the
// edge, so they are never basins (no cliff heuristics).

const Vec3 = require('vec3')
const { performance } = require('node:perf_hooks')

const MIN_DEPTH = 2
const MAX_DEPTH = 6
const MAX_AREA = 64
const BUILT_MARGIN = 2 // no built block within this many columns of a basin
const CASTLE_RING = 6 // castle site box grown by this (moat + apron)
const RADIUS = 48
const Y_UP = 24
const Y_DOWN = 24
const EVERY_MS = 30 * 60 * 1000 // per anchor
const SLICE_MS = 8
const FILL_CAP = 1000 // basin cells added per process

const AIR = /^(air|cave_air|void_air)$/
const LIQUID = /^(water|lava|bubble_column|flowing_water|flowing_lava)$/
// See-through: the heightmap looks past these to the ground under them.
const THROUGH = /^(snow|short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine|glow_lichen|moss_carpet|sugar_cane|bamboo|cactus|sweet_berry_bush|cocoa|seagrass|tall_seagrass|kelp|kelp_plant|pointed_dripstone|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|[a-z_]*_tulip|[a-z_]*_mushroom|[a-z_]*_sapling|[a-z_]*_leaves|[a-z_]*_log|[a-z_]*_wood|pumpkin|melon)$/

function groundKind(name) {
  if (LIQUID.test(name)) return 'liquid'
  if (name !== 'snow' && (/_ore$/.test(name) || name === 'bedrock' || require('./behaviours/flat').isDiggable(name))) return 'natural'
  return 'built' // anything else (planks, torches, chests, cobble) is a player's
}

// Top-down once per column: {g, name, built, liquid} or {unloaded}.
function column(read, x, z, yTop, yBot) {
  let built = false
  for (let y = yTop; y >= yBot; y--) {
    const name = read(x, y, z)
    if (name == null) return { unloaded: true }
    if (AIR.test(name) || THROUGH.test(name)) continue
    const kind = groundKind(name)
    if (kind === 'built' && !/torch|lantern|sign|button|banner|carpet|rail|candle|pressure_plate/.test(name)) {
      return { g: y, name, built: true, liquid: false }
    }
    if (kind === 'built') { built = true; continue } // non-solid build bits (torch) mark the column
    const under = read(x, y - 1, z)
    if (under == null) return { unloaded: true }
    return { g: y, name, built, liquid: kind === 'liquid' || LIQUID.test(under) }
  }
  return { g: yBot - 1, name: null, built, liquid: false, deep: true } // nothing in range: a shaft
}

// Priority-flood over cols[i] (i = (z-z0)*w + (x-x0)); unloaded columns are
// walls that taint whatever they enclose. Returns raw basins.
function flood(cols, w, h) {
  const n = w * h
  const spill = new Float64Array(n).fill(NaN)
  const ground = (i) => (cols[i].unloaded ? Infinity : cols[i].g)
  const heap = [] // binary min-heap of [level, i]
  const push = (e) => { heap.push(e); let c = heap.length - 1; while (c) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p } }
  const pop = () => {
    const top = heap[0], last = heap.pop()
    if (heap.length) {
      heap[0] = last
      let c = 0
      for (;;) {
        const l = 2 * c + 1, r = l + 1
        let m = c
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r
        if (m === c) break;
        [heap[m], heap[c]] = [heap[c], heap[m]]; c = m
      }
    }
    return top
  }
  for (let i = 0; i < n; i++) {
    const x = i % w, z = (i / w) | 0
    if (x === 0 || z === 0 || x === w - 1 || z === h - 1) { spill[i] = ground(i); push([spill[i], i]) }
  }
  const nbrs = (i) => {
    const x = i % w, z = (i / w) | 0, out = []
    if (x > 0) out.push(i - 1)
    if (x < w - 1) out.push(i + 1)
    if (z > 0) out.push(i - w)
    if (z < h - 1) out.push(i + w)
    return out
  }
  while (heap.length) {
    const [lv, i] = pop()
    for (const j of nbrs(i)) {
      if (!Number.isNaN(spill[j])) continue
      spill[j] = Math.max(ground(j), lv)
      push([spill[j], j])
    }
  }
  const seen = new Uint8Array(n)
  const out = []
  for (let s = 0; s < n; s++) {
    if (seen[s] || !(spill[s] > ground(s))) continue
    const idx = [], stack = [s]
    seen[s] = 1
    while (stack.length) {
      const i = stack.pop()
      idx.push(i)
      for (const j of nbrs(i)) if (!seen[j] && spill[j] > ground(j)) { seen[j] = 1; stack.push(j) }
    }
    out.push({ idx, spill })
  }
  return { basins: out, nbrs }
}

// The scar verdict for one raw basin: null (a scar) or the skip reason.
function verdict(cols, w, h, b) {
  if (b.idx.some((i) => cols[i].unloaded || !Number.isFinite(b.spill[i]))) return 'unloaded'
  const depth = Math.max(...b.idx.map((i) => b.spill[i] - cols[i].g))
  if (depth < MIN_DEPTH) return 'shallow'
  if (depth > MAX_DEPTH || b.idx.some((i) => cols[i].deep)) return 'deep'
  if (b.idx.length > MAX_AREA) return 'wide'
  if (b.idx.some((i) => cols[i].liquid)) return 'liquid'
  for (const i of b.idx) {
    const x = i % w, z = (i / w) | 0
    if (x < BUILT_MARGIN || z < BUILT_MARGIN || x >= w - BUILT_MARGIN || z >= h - BUILT_MARGIN) return 'unloaded' // margin outside the scan
    for (let dz = -BUILT_MARGIN; dz <= BUILT_MARGIN; dz++) {
      for (let dx = -BUILT_MARGIN; dx <= BUILT_MARGIN; dx++) {
        const xx = x + dx, zz = z + dz
        if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue
        const c = cols[zz * w + xx]
        if (c.unloaded) return 'unloaded'
        if (c.built) return 'built'
      }
    }
  }
  return null
}

function shape(cols, box, b, read) {
  const w = box.x1 - box.x0 + 1
  const cells = []
  let depth = 0
  for (const i of b.idx) {
    const x = box.x0 + (i % w), z = box.z0 + ((i / w) | 0), c = cols[i]
    depth = Math.max(depth, b.spill[i] - c.g)
    for (let y = c.g + 1; y <= b.spill[i]; y++) {
      const name = read ? read(x, y, z) : 'air'
      if (name != null && AIR.test(name)) cells.push({ x, y, z, name: c.name }) // floor family
    }
  }
  return { cells, depth, area: b.idx.length }
}

// Pure core: [{cells, depth, area, why}] over the box {x0,z0,x1,z1,yTop,yBot};
// why=null marks a scar. Columns may be precomputed (the feeder's slices).
function analyse(read, box, cols) {
  const w = box.x1 - box.x0 + 1, h = box.z1 - box.z0 + 1
  if (!cols) {
    cols = []
    for (let z = box.z0; z <= box.z1; z++) for (let x = box.x0; x <= box.x1; x++) cols.push(column(read, x, z, box.yTop, box.yBot))
  }
  return flood(cols, w, h).basins.map((b) => {
    const why = verdict(cols, w, h, b) // first: an unloaded/infinite spill has no finite fill
    if (!why) return { ...shape(cols, box, b, read), why }
    const i = b.idx[0]
    const g = cols[i].unloaded ? box.yTop : cols[i].g + 1
    return { cells: [], depth: 0, area: b.idx.length, why, at: { x: box.x0 + (i % w), y: g, z: box.z0 + ((i / w) | 0) } }
  })
}

function basins(read, box) {
  return analyse(read, box).filter((b) => !b.why).map(({ cells, depth, area }) => ({ cells, depth, area }))
}

// ---- feeder ----

function anchors(ctx) {
  const out = []
  const put = (kind, s) => { if (s && [s.x, s.y, s.z].every(Number.isFinite)) out.push({ kind, x: Math.floor(s.x), y: Math.floor(s.y), z: Math.floor(s.z) }) }
  put('castle', ctx.castle && ctx.castle.site)
  put('home', ctx.home && ctx.home.site)
  put('farm', ctx.farmBuild && ctx.farmBuild.site)
  return out
}

function nearCastle(ctx, x, z) {
  const castle = require('./castle')
  return !!castle.anyCastle(ctx, (c) => {
    const { w, d } = castle.siteDimensions(c.rot | 0, c.blueprintVersion)
    return x >= c.site.x - CASTLE_RING && x < c.site.x + w + CASTLE_RING && z >= c.site.z - CASTLE_RING && z < c.site.z + d + CASTLE_RING
  })
}

function planBlocked(ctx, b) {
  const scars = require('./scars')
  const planned = require('./litter').planned
  try {
    return b.cells.some((c) => nearCastle(ctx, c.x, c.z) || planned(ctx, c, c.name) || scars.reserved(ctx, c))
  } catch (_) { return true }
}

const readOf = (bot) => (x, y, z) => {
  const b = bot.blockAt(new Vec3(x, y, z))
  return b ? b.name : null
}

// Called from the tick when idle-eligible: one SLICE_MS slice per call.
// Process-wide: the cap must survive reconnects (a new ctx per connection).
const proc = { added: 0, capped: false }

function feed(bot, ctx, now = Date.now(), stopAt = null) {
  const st = ctx._basins || (ctx._basins = { last: {}, job: null })
  if (proc.added >= FILL_CAP) {
    if (!proc.capped) { proc.capped = true; console.log(`basin cap reached n=${proc.added}`) }
    return
  }
  const dim = (bot.game && bot.game.dimension) || null
  const read = readOf(bot)
  if (st.job && st.job.dim !== dim) st.job = null // terrain from another dimension
  if (!st.job) {
    // An anchor whose own column is not loaded keeps its cadence for later.
    const a = anchors(ctx).find((p) => !(now - (st.last[`${p.kind}:${p.x},${p.z}`] || -Infinity) < EVERY_MS) && read(p.x, p.y, p.z) != null)
    if (!a) return
    st.last[`${a.kind}:${a.x},${a.z}`] = now
    st.job = { dim, box: { x0: a.x - RADIUS, x1: a.x + RADIUS, z0: a.z - RADIUS, z1: a.z + RADIUS, yTop: a.y + Y_UP, yBot: a.y - Y_DOWN }, cols: [], i: 0, out: null }
  }
  const job = st.job, box = job.box
  const w = box.x1 - box.x0 + 1, n = w * (box.z1 - box.z0 + 1)
  const stop = stopAt == null ? performance.now() + SLICE_MS : stopAt
  while (job.i < n) {
    job.cols.push(column(read, box.x0 + (job.i % w), box.z0 + ((job.i / w) | 0), box.yTop, box.yBot))
    job.i++
    if ((job.i & 15) === 0 && performance.now() >= stop) return
  }
  if (!job.out) { job.out = analyse(read, box, job.cols).filter((b) => b.why !== 'shallow'); return } // flood gets its own slice
  const scars = require('./scars')
  while (job.out.length) {
    if (performance.now() >= stop) return // one basin per check: the rest next tick
    const b = job.out.shift()
    if (!b.why && !b.cells.length) continue
    const why = b.why || (planBlocked(ctx, b) ? 'plan' : null)
    const at = b.at || b.cells[0]
    if (why) { console.log(`basin skip why=${why} at=${at.x},${at.y},${at.z}`); continue }
    let k = 0
    for (const c of b.cells) {
      if (proc.added >= FILL_CAP) break
      if (scars.add(ctx, { x: c.x, y: c.y, z: c.z }, c.name, dim, 'basin', now)) { k++; proc.added++ }
    }
    if (k) {
      console.log(`scar add cause=basin n=${k} depth=${b.depth} area=${b.area} at=${at.x},${at.y},${at.z}`)
      try { require('./metrics').scars.inc({ cause: 'basin' }, k) } catch (_) { /* metrics optional */ }
    }
  }
  st.job = null
}

module.exports = { basins, analyse, column, feed, MIN_DEPTH, MAX_DEPTH, MAX_AREA, EVERY_MS, FILL_CAP }
