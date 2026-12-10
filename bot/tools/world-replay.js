#!/usr/bin/env node
'use strict'

// h0lo.10: saved-world replay. A slice (bounded voxel box + worker pose, pack
// and memory, all rebased so the site origin is 0,0 and names replaced) runs
// through the ordinary ticker with the terrain matrix's modeled body.
//   node bot/tools/world-replay.js <slice.json> [--minutes N]
//   node bot/tools/world-replay.js capture --region <dir> --box x1,y1,z1,x2,y2,z2
//     --pose x,y,z --bot <name> [--owner <name>] [--names a,b] [--memory <file>]
//     [--pack name:n,...] [--origin x,z] --out <name>
// Real slices live in WORLD_REPLAY_DIR, never in git. Read-only on every input.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const Vec3 = require('vec3')

const LIMIT = 1024 // a rebased coordinate beyond this is treated as absolute: fail closed
const BOT = 'BuilderA'
const OWNER = 'Alex'
const XZ = /^(x|z|cx|cz|minX|maxX|minZ|maxZ)$/
const TRIPLE = /^(-?\d+),(-?\d+),(-?\d+)$/
const IP = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b/i
const HOST = /\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*[a-z]\b/i // any dotted name: fail closed
const WORLD_ID = /spawn:|level:/ // serialized world identities carry the spawn point

// Rebase every x/z in a JSON value by (-ox, -oz) and replace names; strings
// "x,y,z" (block keys) are rebased too. Returns a new value.
function rebase(v, ox, oz, names) {
  if (Array.isArray(v)) return v.map(e => rebase(e, ox, oz, names))
  if (typeof v === 'string') {
    const m = TRIPLE.exec(v)
    if (m) return `${+m[1] - ox},${m[2]},${+m[3] - oz}`
    if (WORLD_ID.test(v)) return 'replay-world'
    return names[v] ?? v
  }
  if (!v || typeof v !== 'object') return v
  const out = {}
  for (const [k, e] of Object.entries(v)) {
    const nk = typeof k === 'string' ? rebase(k, ox, oz, names) : k
    out[nk] = typeof e === 'number' && XZ.test(k) ? e - (/x$/i.test(k) ? ox : oz) : rebase(e, ox, oz, names)
  }
  return out
}

// Fail closed: every reason the slice must not be used or committed.
function check(slice, extraNames = []) {
  const bad = []
  if (slice?.rebased !== true) bad.push('slice is not marked rebased')
  const walk = (v, at) => {
    if (Array.isArray(v)) return v.forEach((e, i) => walk(e, `${at}[${i}]`))
    if (typeof v === 'string') {
      const m = TRIPLE.exec(v)
      if (m && (Math.abs(+m[1]) > LIMIT || Math.abs(+m[3]) > LIMIT)) bad.push(`${at}: absolute coordinate ${v}`)
      if (IP.test(v)) bad.push(`${at}: IP address`)
      if (WORLD_ID.test(v)) bad.push(`${at}: world identity`)
      if (HOST.test(v)) bad.push(`${at}: hostname`)
      if (extraNames.includes(v)) bad.push(`${at}: player name`)
      return
    }
    if (!v || typeof v !== 'object') return
    for (const [k, e] of Object.entries(v)) {
      walk(k, `${at}{key}`)
      if (typeof e === 'number' && XZ.test(k) && Math.abs(e) > LIMIT) bad.push(`${at}.${k}: absolute coordinate ${e}`)
      else walk(e, `${at}.${k}`)
    }
  }
  walk(slice, 'slice')
  return bad
}

// Region reader (anvil, 1.18+ sections), the private helper's logic.
async function readChunk(buf, x, z) {
  const nbt = require('prismarine-nbt')
  const idx = ((x & 31) + (z & 31) * 32) * 4
  const off = buf.readUIntBE(idx, 3) * 4096
  if (!off) return null
  const len = buf.readUInt32BE(off)
  const type = buf[off + 4]
  const packed = buf.subarray(off + 5, off + len + 4)
  const data = type === 2 ? zlib.inflateSync(packed) : type === 1 ? zlib.gunzipSync(packed) : packed
  const { parsed } = await nbt.parse(data)
  return new Map(nbt.simplify(parsed).sections.map(({ Y, block_states: bs }) => {
    const palette = bs?.palette?.map(b => b.Name.replace(/^minecraft:/, '')) || []
    const bits = Math.max(4, Math.ceil(Math.log2(palette.length)))
    const words = bs?.data?.map(p => typeof p === 'bigint' ? p : (BigInt(p[0] >>> 0) << 32n) + BigInt(p[1] >>> 0))
    return [Y, { palette, bits, words, n: Math.floor(64 / bits), mask: BigInt((1 << bits) - 1) }]
  }))
}
function blockIn(chunk, x, y, z) {
  const s = chunk?.get(y >> 4)
  if (!s?.palette?.length) return 'air'
  if (s.palette.length === 1) return s.palette[0]
  const idx = ((y & 15) << 8) + ((z & 15) << 4) + (x & 15)
  const w = s.words[Math.floor(idx / s.n)]
  return s.palette[Number((w >> BigInt((idx % s.n) * s.bits)) & s.mask)]
}

const nums = s => String(s).split(',').map(Number)

async function capture(o) {
  const ints = (s, n, what) => {
    const v = nums(s)
    if (v.length !== n || !v.every(Number.isFinite)) throw new Error(`--${what} needs ${n} numbers`)
    return v.map(Math.floor)
  }
  const [x1, y1, z1, x2, y2, z2] = ints(o.box, 6, 'box')
  const [ox, oz] = o.origin ? ints(o.origin, 2, 'origin') : [Math.min(x1, x2), Math.min(z1, z2)]
  const span = [Math.abs(x2 - x1), Math.abs(y2 - y1), Math.abs(z2 - z1)].map(d => d + 1)
  if (span[0] * span[1] * span[2] > 4_000_000) throw new Error('--box is larger than 4M voxels')
  if ([x1 - ox, x2 - ox, z1 - oz, z2 - oz].some(v => Math.abs(v) > LIMIT)) throw new Error(`--box is more than ${LIMIT} from --origin`)
  if (!fs.statSync(o.region, { throwIfNoEntry: false })?.isDirectory()) throw new Error('--region is not a directory')
  const [px, py, pz] = ints(o.pose, 3, 'pose')
  const names = { [o.bot]: BOT }
  if (o.owner) names[o.owner] = OWNER
  const others = o.names ? o.names.split(',').filter(Boolean) : []
  others.forEach((n, i) => { names[n] ??= `Player${i + 1}` })
  const blocks = {}
  const regions = new Map()
  const chunks = new Map()
  for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) {
    for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) {
      const ck = `${x >> 4},${z >> 4}`
      if (!chunks.has(ck)) {
        const rf = path.join(o.region, `r.${x >> 9}.${z >> 9}.mca`)
        if (!regions.has(rf)) regions.set(rf, fs.existsSync(rf) ? fs.readFileSync(rf) : null)
        const buf = regions.get(rf)
        const chunk = buf && await readChunk(buf, x >> 4, z >> 4)
        if (!chunk) throw new Error(`chunk ${ck} is not saved (missing terrain is not air)`)
        chunks.set(ck, chunk)
      }
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) {
        const n = blockIn(chunks.get(ck), x, y, z)
        if (n !== 'air' && n !== 'cave_air') blocks[`${x - ox},${y},${z - oz}`] = n
      }
    }
  }
  let memory = null
  if (o.memory) {
    const doc = JSON.parse(fs.readFileSync(o.memory, 'utf8'))
    delete doc.world // carries the spawn point; the replay writes its own
    delete doc.visited // chunk coordinates, not needed for a stall replay
    memory = rebase(doc, ox, oz, names)
  }
  const pack = o.pack ? o.pack.split(',').map(s => { const [name, n] = s.split(':'); return { name, count: +n } }) : undefined
  const slice = {
    rebased: true,
    box: { min: { x: Math.min(x1, x2) - ox, y: Math.min(y1, y2), z: Math.min(z1, z2) - oz }, max: { x: Math.max(x1, x2) - ox, y: Math.max(y1, y2), z: Math.max(z1, z2) - oz } },
    pose: { x: px - ox + 0.5, y: py, z: pz - oz + 0.5 }, // the voxel's centre
    pack, memory, blocks,
  }
  const bad = check(slice, Object.keys(names))
  if (bad.length) throw new Error(`sanitizer refused the slice:\n  ${bad.slice(0, 20).join('\n  ')}`)
  const dir = process.env.WORLD_REPLAY_DIR
  if (!dir) throw new Error('WORLD_REPLAY_DIR is not set (slices never live in the repo)')
  const out = path.join(dir, path.basename(o.out).replace(/(\.json)?$/, '.json'))
  fs.writeFileSync(out, JSON.stringify(slice) + '\n', { flag: 'wx' }) // never overwrite (the source memory may sit there)
  return out
}

// Same loop as the no-stall matrix: ordinary ticker, modeled walking.
async function replay(slice, minutes = 10) {
  const bad = check(slice)
  if (bad.length) throw new Error(`sanitizer refused the slice:\n  ${bad.slice(0, 20).join('\n  ')}`)
  if (!Number.isFinite(minutes) || minutes * 60 < 1 || minutes > 24 * 60) throw new Error('--minutes must be between 1/60 and 1440')
  const { setup, names, key } = require('../test/fixtures/fleet-castle')
  const { solid, standable } = require('../test/fixtures/terrain')
  const { worldKey } = require('../src/memory-location')
  const { min, max } = slice.box
  const saved = new Map(Object.entries(slice.blocks))
  const terrain = (x, y, z) => {
    if (x < min.x || x > max.x || z < min.z || z > max.z) return 'air' // the box bounds the world
    if (y < min.y) return 'bedrock'
    return y > max.y ? 'air' : saved.get(`${x},${y},${z}`) || slice.layers?.[y] || 'air' // layers: per-y default, for compact synthetic slices
  }
  const cleanups = []
  const restores = []
  const mock = (obj, k, fn) => { const was = obj[k]; obj[k] = fn; restores.push(() => { obj[k] = was }) }
  try {
    const { client, blocks, dir } = setup({ after: fn => cleanups.push(fn) })
    const name = (x, y, z) => blocks.get(`${x},${y},${z}`) || terrain(x, y, z)
    // Captured memory runs at its own save time, so its backoffs and marks are as fresh as they were.
    let now = Number.isFinite(slice.memory?.savedAt) ? slice.memory.savedAt : 1_800_000_000_000
    let seed = 1
    mock(Math, 'random', () => (seed = (seed * 16807) % 2147483647) / 2147483647)
    mock(Date, 'now', () => now)
    const logs = []
    mock(console, 'log', s => logs.push(String(s)))
    const w = client(names[0])
    const { bot, ctx, ticker } = w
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
    if (Array.isArray(slice.pack)) { // the held stack is the one placed and consumed
      const stacks = slice.pack.map(s => ({ ...s }))
      let held = stacks[0]
      bot.inventory.items = () => stacks.filter(s => s.count > 0)
      bot.equip = async it => { held = stacks.find(s => s.name === (it?.name ?? it)) || held }
      bot.placeBlock = async (ref, face) => {
        const at = ref.position.plus(face)
        if (!held || held.count <= 0) throw new Error('nothing in hand')
        if (solid(bot.blockAt(at).name)) throw new Error('occupied')
        bot.placed.push(at)
        blocks.set(key(at), held.name)
        held.count--
      }
    }
    const landing = t => {
      for (let dy = 0; dy <= 6; dy++) {
        for (const y of [t.y - dy, t.y + dy]) {
          for (const dx of [0, -1, 1]) {
            for (const dz of [0, -1, 1]) if (standable(name, t.x + dx, y, t.z + dz)) return new Vec3(t.x + dx, y, t.z + dz)
          }
        }
      }
      return null
    }
    const p = slice.pose
    bot.entity.position = new Vec3(p.x, p.y, p.z)
    bot.entity.onGround = true
    const ownerAt = landing({ x: 0, y: Math.floor(p.y), z: 0 })
    if (ownerAt) Object.values(bot.players)[0].entity.position = ownerAt
    bot.pathfinder.setGoal = function (g) {
      this.goal = g
      const q = g?.pos ? { x: g.pos.x + 1, y: g.pos.y, z: g.pos.z }
        : g && Number.isFinite(g.x) && Number.isFinite(g.z) ? { x: g.x, y: g.y ?? bot.entity.position.y, z: g.z } : null
      const to = q && landing({ x: Math.floor(q.x), y: Math.floor(q.y), z: Math.floor(q.z) })
      if (to) bot.entity.position = to.offset(0.5, 0, 0.5)
    }
    if (slice.memory) {
      const doc = { ...slice.memory, world: worldKey(bot) }
      // The shared project file is not in the slice: resume a fleet castle as this worker's own.
      if (doc.fleetCastle && !doc.castle) {
        const { fleetProject, fleetId, world, dimension, ...own } = doc.fleetCastle // eslint-disable-line no-unused-vars
        doc.castle = own
        delete doc.fleetCastle
      }
      fs.writeFileSync(path.join(dir, names[0] + '.json'), JSON.stringify(doc))
      w.restore()
    }
    if (!ctx.castle) {
      w.say('build castle 10')
      for (let n = 0; n < 40 && !ctx.castle; n++) { await w.tickSearch(); now += 1000 }
    }
    const ticks = Math.round(minutes * 60)
    for (let i = 0; i < ticks; i++) {
      w.activate()
      await ticker.tick()
      await new Promise(resolve => setImmediate(resolve))
      now += 1000
    }
    bot.entity.position = bot.entity.position.offset(5, 0, 0) // close the open idle episode
    await ticker.tick()
    if (process.env.WORLD_REPLAY_LOG) process.stderr.write(logs.join('\n') + '\n')
    const idle = {}
    const choices = {}
    let rounds = 0
    for (const l of logs) {
      const m = /^idle bot=\S+ reason=(\S+) secs=(\d+) /.exec(l)
      if (m) idle[m[1]] = (idle[m[1]] || 0) + +m[2]
      const d = /^stall decide .*\bchoice=(\S+)/.exec(l)
      if (d) { rounds++; choices[d[1]] = (choices[d[1]] || 0) + 1 }
    }
    const idleSecs = Object.values(idle).reduce((a, b) => a + b, 0)
    const placed = bot.placed.length
    const standing = placed === 0 && idleSecs * 2 >= ticks
    return { standing, idle, idleSecs, rounds, choices, placed, castle: !!ctx.castle, secs: ticks }
  } finally {
    for (const r of restores.reverse()) r()
    for (const c of cleanups) c()
  }
}

const line = (file, r) => `world-replay slice=${path.basename(file)} verdict=${r.standing ? 'standing' : 'moving'} ` +
  `idle=${JSON.stringify(r.idle)} rounds=${r.rounds} choices=${JSON.stringify(r.choices)} placed=${r.placed} castle=${r.castle} secs=${r.secs}`

function opts(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i]
    else o._.push(argv[i])
  }
  return o
}

async function main(argv) {
  const o = opts(argv)
  if (o._[0] === 'capture') {
    for (const k of ['region', 'box', 'pose', 'bot', 'out']) if (!o[k]) throw new Error(`capture needs --${k}`)
    process.stdout.write(`world-replay captured ${await capture(o)}\n`)
    return
  }
  const file = o._[0]
  if (!file) throw new Error('usage: world-replay.js <slice.json> [--minutes N] | capture ...')
  const r = await replay(JSON.parse(fs.readFileSync(file, 'utf8')), o.minutes ? +o.minutes : 10)
  process.stdout.write(line(file, r) + '\n')
}

if (require.main === module) {
  main(process.argv.slice(2)).then(() => process.exit(0), e => { process.stderr.write(`world-replay: ${e.message}\n`); process.exit(1) })
}

module.exports = { rebase, check, replay, capture, line, LIMIT }
