'use strict'

// Heal step (idkcraft-mhv0.2): refill due scar-ledger cells (src/scars.js)
// bottom-up with one bot.buildCells batch at a time (v2 body). Each cell is
// re-checked right before its batch: a cell that is no longer air, is planned
// or sits next to a player build drops out of the ledger; an occupied,
// unsupported or unloaded cell waits. A column's top cell takes the surface
// family of its rim, lower cells the ledgered block (or any fill block).
// Pack stock only, above the castle/shelter reserves. Bounded per step.

const { Vec3 } = require('vec3')
const scars = require('../scars')
const { stepDone, stepGen } = require('../step')
const { SCAFFOLD_LOW } = require('../budget')
const { fullBlock } = require('../block-shape')

const BATCH_R = 8
const MAX_PLACED = 48
const MAX_MS = 3 * 60 * 1000
const MAX_FAILS = 3
const HOLD_MS = 5 * 60 * 1000 // nothing fillable now: let the menu move on
const STONE = new Set(['stone', 'cobblestone', 'cobbled_deepslate', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff'])
const FILL = new Set(['dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', ...STONE])
const ANY = [...FILL, 'sand', 'red_sand', 'gravel'] // every block a cell may take
const DIRTY = new Set(['dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'mycelium'])
const LOWER = { stone: 'cobblestone', deepslate: 'cobbled_deepslate', grass_block: 'dirt', podzol: 'dirt', mycelium: 'dirt' }
const isAir = (b) => !!b && /^(air|cave_air|void_air)$/.test(b.name)
let said = false

// Spendable pack blocks: per-name counts plus the reserve pools (castle
// stone reserve SCAFFOLD_LOW + shelter pillar, shelter dirt reserve).
// mhv0.4: the dirt floor is never above the step's starting dirt, so dirt a
// borrow column brought in is spendable (the pack never ends below its start).
function stock(bot, h = null) {
  const count = packCount(bot)
  const shelter = require('./castle').SHELTER_RESERVE
  let stone = -(SCAFFOLD_LOW + shelter)
  for (const n of STONE) stone += count[n] || 0
  const floor = h && Number.isFinite(h.dirt0) ? Math.min(shelter, h.dirt0) : shelter
  return { count, pool: { stone, dirt: (count.dirt || 0) - floor } }
}
function packCount(bot) {
  const count = {}
  try {
    for (const it of bot.inventory.items() || []) if (it && it.count > 0) count[it.name] = (count[it.name] || 0) + it.count
  } catch (_) { /* no inventory: none */ }
  return count
}
const poolOf = (n) => (STONE.has(n) ? 'stone' : n === 'dirt' ? 'dirt' : null)
function can(s, n) {
  const p = poolOf(n)
  return (s.count[n] || 0) > 0 && (!p || s.pool[p] > 0)
}
function take(s, n) {
  s.count[n]--
  const p = poolOf(n)
  if (p) s.pool[p]--
  return n
}
function anyStock(bot) {
  const s = stock(bot)
  return ANY.some((n) => can(s, n))
}

// Top cell: the rim's surface family; null = wait for that block.
const RIM_R = 6
function topBlock(bot, e, s, anchored) {
  const tally = {}
  // mhv0.5: rings outward at the top y until one sees ground, so interior columns of a wide basin read the rim
  // (digs/blasts keep the 1-ring + ledgered name: their name is the removed block itself)
  const maxR = e.cause === 'basin' ? RIM_R : 1
  for (let r = 1; r <= maxR && !Object.keys(tally).length; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
        const b = bot.blockAt(new Vec3(e.x + dx, e.y, e.z + dz))
        if (!b || isAir(b)) continue
        const f = DIRTY.has(b.name) ? 'dirt' : STONE.has(b.name) ? 'stone' : /^(sand|red_sand|gravel)$/.test(b.name) ? b.name : null
        if (f) tally[f] = (tally[f] || 0) + 1
      }
    }
  }
  const own = DIRTY.has(e.name) ? 'dirt' : STONE.has(e.name) ? 'stone' : e.name
  const fam = Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0] || own
  const want = fam === 'dirt' ? ['grass_block', 'dirt'] : fam === 'stone' ? ['stone', 'cobblestone', 'deepslate', 'cobbled_deepslate'] : [fam]
  // Sand and gravel cannot cap an unsupported opening.
  if (anchored && !FILL.has(want[0])) return null
  const n = want.find((w) => can(s, w))
  if (!n) for (const w of want) s.need.add(w) // mhv0.4: what a source leg should bring
  return n ? take(s, n) : null
}

function lowerBlock(e, s) {
  const n = [e.name, LOWER[e.name]].find((w) => w && FILL.has(w) && can(s, w)) || [...FILL].find((w) => can(s, w))
  if (!n) for (const w of FILL) s.need.add(w)
  return n ? take(s, n) : null
}

function drop(ctx, e, why) {
  const i = (ctx.scars || []).indexOf(e)
  if (i >= 0) ctx.scars.splice(i, 1)
  console.log(`heal drop ${e.x},${e.y},${e.z} why=${why}`)
}

function strike(ctx, e, why) {
  e.fails = (e.fails || 0) + 1
  if (e.fails < MAX_FAILS) return
  console.log(`heal retire ${e.x},${e.y},${e.z} ${e.name} why=${why}`)
  drop(ctx, e, 'retired')
}

// Even after tower handback a distant cave scar can send the crew straight
// back underground after retreat. Defer it without modifying the repair ledger.
function minWorkY(bot, ctx) {
  const { towerCleanup, orderOwnsStep } = require('../house-priority')
  const grade = ctx.castle?.site?.y
  if (!Number.isFinite(grade) || orderOwnsStep(ctx, 'heal')) return -Infinity
  const residence = ctx.castle.fleetProject && !ctx.castle.parked && require('../castle').shelvable(ctx.castle)
  if (!residence && !towerCleanup(ctx)) return -Infinity
  return bot.entity.position.y < grade - REACH ? Infinity : grade - REACH
}

// A no-edit approach from the yard cannot climb a detached tower post.
// Keep high scars in the ledger until we reach their level independently.
function workHeight(bot, ctx, minY = minWorkY(bot, ctx)) {
  const maxY = minY === -Infinity ? Infinity : Math.max(ctx.castle.site.y, bot.entity.position.y) + REACH
  return e => e.y >= minY && e.y <= maxY
}

// Re-verified cells of the nearest fillable due group, bottom-up, each with a block.
function plan(bot, ctx, h, cap) {
  h.need = new Set()
  h.wait = new Set()
  // Cells a source trip fetched for stay due even once the trip ends inside LEFT_DIST of them.
  const due0 = scars.due(bot, ctx)
  const own = (ctx.scars || []).filter((e) => h.target && h.target.has(key3(e)) && !due0.includes(e))
  const minY = minWorkY(bot, ctx)
  const inRange = workHeight(bot, ctx, minY)
  const due = [...own, ...due0].filter((e) => inRange(e) && (e.fails || 0) < MAX_FAILS)
  // Distance ranks can flip each tick. Revalidate the active group first.
  const active = h.approach ? due.findIndex(e => key3(e) === h.approach) : -1
  if (active > 0) due.unshift(...due.splice(active, 1))
  const seen = new Set()
  for (const c0 of due) {
    if (seen.has(c0)) continue
    const group = due.filter((e) => !seen.has(e) && Math.hypot(e.x - c0.x, e.y - c0.y, e.z - c0.z) <= BATCH_R).sort((a, b) => a.y - b.y)
    for (const e of group) seen.add(e)
    const cells = planGroup(bot, ctx, h, group)
    if (bot.pathfinder && cells.length) {
      // A low cell across the group must not hide a repair at our feet.
      // Keep columns bottom-up even when their top is closer to us.
      const far = new Set()
      const nearby = cells.filter(c => {
        const column = c.e.x + ',' + c.e.z
        if (!withinReach(bot.entity.position, c)) far.add(column)
        return !far.has(column)
      })
      if (nearby.length) return nearby.slice(0, cap)
      if (Number.isFinite(minY)) {
        const grade = ctx.castle.site.y
        const tried = new Set()
        for (const [i, cell] of cells.entries()) {
          const column = cell.e.x + ',' + cell.e.z
          if (tried.has(column)) continue
          tried.add(column)
          if (cell.e.y < grade - 1) {
            cell.rim = rimGoal(bot, cell.e, grade)
            if (!cell.rim) continue
          }
          // Keep the rest of the batch due during the approach, even
          // when it comes within the ordinary scar deferral distance.
          return cells.slice(i, i + cap)
        }
        h.why = 'no-rim'
        continue
      }
    }
    if (cells.length) return cells.slice(0, cap) // bottom-up prefix keeps every floor
  }
  return null
}

// A logged surface may have lost its lower layer entirely. The builder
// can use a solid side face. Never cover an unseen, wet or occupied shaft.
function sideSupport(bot, pos, occ) {
  if (!isAir(bot.blockAt(pos.offset(0, 1, 0)))) return false
  let anchor = false
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const b = bot.blockAt(pos.offset(x, 0, z))
    if (!b || isLiquid(b) || b.isWaterlogged || String(b.getProperties?.()?.waterlogged) === 'true') return false
    if (FILL.has(b.name) && fullBlock(b)) anchor = true
  }
  if (!anchor) return false
  for (let depth = 1; depth <= 32; depth++) {
    const q = pos.offset(0, -depth, 0)
    const b = bot.blockAt(q)
    if (!isAir(b)) return !!b && FILL.has(b.name) && fullBlock(b) &&
      !b.isWaterlogged && String(b.getProperties?.()?.waterlogged) !== 'true'
    if (occ.cellOccupied(bot, q.x, q.y, q.z) || occ.cellOccupiedByMob(bot, q.x, q.y, q.z)) return false
  }
  return false
}

function tillableSoil(bot, pos) {
  const b = bot.blockAt(pos)
  return ['dirt', 'grass_block'].includes(b?.name) && isAir(bot.blockAt(pos.offset(0, 1, 0))) ? b : null
}

function planGroup(bot, ctx, h, group) {
  const flat = require('./flat')
  const occ = require('../cell-occupancy')
  const litter = require('../litter')
  const k = (x, y, z) => `${x},${y},${z}`
  const inGroup = new Set(group.map((e) => k(e.x, e.y, e.z)))
  const ok = new Set()
  const s = stock(bot, h)
  s.need = h.need || (h.need = new Set())
  const cells = []
  for (const e of group) {
    const pos = new Vec3(e.x, e.y, e.z)
    const b = bot.blockAt(pos)
    if (!b) { h.why = 'unloaded'; continue } // never blind
    const escape = e.cause === 'escape'
    if (escape && e.name === 'farmland' && ['dirt', 'grass_block'].includes(b.name)) {
      if (tillableSoil(bot, pos) && bot.inventory.items().some(i => i.name.endsWith('_hoe'))) {
        if (cells.length) return cells
        return [{ e, till: true }]
      }
      continue
    }
    if (!isAir(b) && !(escape && b.name === 'water')) { drop(ctx, e, `now-${b.name}`); continue }
    const marker = flat.structureNear(bot, e.x, e.y, e.z)
    if (!escape && (marker || litter.planned(ctx, pos, e.name))) { drop(ctx, e, marker ? `near-${marker}` : 'planned'); continue }
    if (occ.cellOccupied(bot, e.x, e.y, e.z) || occ.cellOccupiedByMob(bot, e.x, e.y, e.z)) { h.why = 'occupied'; continue }
    const below = bot.blockAt(pos.offset(0, -1, 0))
    const floored = ok.has(k(e.x, e.y - 1, e.z)) || (below && below.boundingBox === 'block' && !flat.isLiquidName(below.name))
    const side = escape && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([x, z]) =>
      bot.blockAt(pos.offset(x, 0, z))?.boundingBox === 'block')
    const top = !inGroup.has(k(e.x, e.y + 1, e.z))
    const anchored = !floored && !escape && top && isAir(below) &&
      !inGroup.has(k(e.x, e.y - 1, e.z)) && sideSupport(bot, pos, occ)
    if (!floored && !side && !anchored) { h.why = 'no-floor'; continue }
    const original = e.name === 'farmland' || e.name === 'grass_block' ? 'dirt' : e.name
    let block
    if (escape && (FILL.has(original) || original === 'deepslate_tiles')) {
      if (can(s, original)) block = take(s, original)
      else s.need.add(original)
    } else block = top ? topBlock(bot, e, s, anchored) : lowerBlock(e, s)
    if (!block) { h.why = top ? 'top-waits' : 'no-fill'; h.wait.add(key3(e)); continue }
    ok.add(k(e.x, e.y, e.z))
    cells.push({ e, block, anchored })
  }
  return cells
}

// --- mhv0.4: fill material without new scars -------------------------------
// The plan wants blocks the pack lacks (h.need): first a remembered chest that
// holds them (withdraw, packroom path), else for dirt a borrow column: stand on
// grass/dirt with dirt at depth 2 and 3, dig down 3 (the drops land on the
// body), refill cobble, cobble, dirt in one batch: net +2 dirt, surface kept.
// A dug cell left open (flight died) is ledgered cause=dig by scars.js and
// healed later; that is the only safety net. Never the equip scoop.
const key3 = (p) => `${p.x},${p.y},${p.z}`
const REACH = 4
const WALK_TICKS = 90
const SRC_MS = 60 * 1000
const WITHDRAW = 64
const MAX_CHESTS = 2
const MAX_BORROWS = 8
const BORROW_R = 6
const PICKUP_MS = 800
const isLiquid = (b) => !!b && /water|lava|bubble_column/.test(b.name)

// The nearest remembered chest (home first) whose last read holds any of names.
function fillChest(bot, ctx, names) {
  const cs = require('../cheststock')
  const d = ctx.healChestDistrust || {}
  const bp = bot && bot.entity && bot.entity.position
  const minY = minWorkY(bot, ctx)
  const near = (c) => c.y >= minY && (!bp || Math.hypot(c.x - bp.x, c.y - bp.y, c.z - bp.z) <= scars.RANGE)
  const home = ctx.home && ctx.home.chest
  const hl = ctx.chestLast && ctx.chestLast.home
  if (home && hl && d[key3(home)] !== hl.at && near(home) && cs.homeStockOf(ctx, names) > 0) return { x: home.x, y: home.y, z: home.z, at: hl.at, contents: cs.slotContents(ctx, 'home') }
  let best = null
  for (const c of [ctx.chests, ctx.peerChests].flatMap((l) => (Array.isArray(l) ? l : []))) {
    if (!c || !c.contents || !Number.isFinite(c.at) || d[key3(c)] === c.at || !near(c)) continue
    if (home && hl && key3(c) === key3(home)) continue // the live home read above wins; after a restart the registry copy counts
    if (!names.some((n) => (c.contents[n] || 0) > 0)) continue
    const dist = bp ? Math.hypot(c.x - bp.x, c.y - bp.y, c.z - bp.z) : 0
    if (!best || dist < best.dist) best = { c, dist }
  }
  return best ? { x: best.c.x, y: best.c.y, z: best.c.z, at: best.c.at, contents: best.c.contents } : null
}

function distrust(ctx, c) {
  (ctx.healChestDistrust || (ctx.healChestDistrust = {}))[key3(c)] = c.at
}

const stopGoal = (bot, ctx) => require('./util').clearGoal(bot, ctx)

// Walk toward goal; true = arrived. Gives up (src dropped) after WALK_TICKS.
function walk(bot, ctx, h, k, goal, arrived) {
  if (arrived) { stopGoal(bot, ctx); return true }
  if (++h.src.ticks > WALK_TICKS) {
    console.log(`heal source far kind=${h.src.kind} at=${k}`)
    if (h.src.kind === 'chest') distrust(ctx, h.src.c)
    else (h.borrowSkip || (h.borrowSkip = new Set())).add(k)
    stopGoal(bot, ctx)
    h.src = null
    return false
  }
  try {
    goal.tidyWalk = true // body.js: a no-edit walk, sourcing never digs or scaffolds on the way
    if (ctx.lastGoalKey !== `heal-src:${k}` || !bot.pathfinder.goal) {
      require('../body').claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work', { noEditWalk: true }) // settings before the first path (gather pickup shape)
      require('./util').issueGoal(bot, ctx, goal, `heal-src:${k}`, false)
    }
  } catch (_) { /* retry next tick */ }
  return false
}

// The flight still owns the body: same step generation, heal still running, same leg.
// Fight/retreat preempt inside work mode without a step or owner change: fight.js
// stamps ctx.fightId with the hostile it engages, index.js sets ctx.retreat.
const alive = (ctx, h, src, gen) => h.src === src && ctx.heal === h && ctx.step === 'heal' && stepGen(ctx) === gen &&
  (!ctx.body || !ctx.body.owner || ctx.body.owner === 'work') &&
  (ctx.fightId || null) === src.fight0 && !ctx.retreat

// True while a source leg owns the tick.
function source(bot, ctx, h) {
  if (!h.src) {
    if (!h.need || !h.need.size) return false
    const names = [...h.need]
    const c = (h.chests || 0) < MAX_CHESTS && fillChest(bot, ctx, names)
    if (c) h.src = { kind: 'chest', c, names, ticks: 0 }
    else if ((h.borrows || 0) < MAX_BORROWS && h.need.has('dirt')) {
      const col = borrowColumn(bot, ctx, h)
      if (col) h.src = { kind: 'borrow', col, ticks: 0 }
    }
    if (!h.src) return false
    h.target = new Set([...(h.target || []), ...h.wait])
  }
  if ((h.src.c ? h.src.c.y : h.src.col.y - 2) < minWorkY(bot, ctx)) return false
  if (h.src.kind === 'chest') chestLeg(bot, ctx, h)
  else borrowLeg(bot, ctx, h)
  return true
}

function chestLeg(bot, ctx, h) {
  const src = h.src
  const c = src.c
  const bp = bot.entity.position
  const { goals } = require('mineflayer-pathfinder')
  if (!walk(bot, ctx, h, key3(c), new goals.GoalNear(c.x, c.y, c.z, 2), Math.hypot(c.x + 0.5 - bp.x, c.y + 0.5 - bp.y, c.z + 0.5 - bp.z) <= REACH)) return
  src.busy = Date.now()
  src.fight0 = ctx.fightId || null
  const gen = stepGen(ctx)
  const names = src.names.filter((n) => !c.contents || (c.contents[n] || 0) > 0)
  void (async () => {
    const pr = require('./packroom')
    let got = 0
    const ok = () => alive(ctx, h, src, gen)
    try {
      // One open, ownership re-checked once the window is up and before each draw.
      await pr.withChest(bot, ctx, async (window) => {
        const stacks = typeof window.containerItems === 'function' ? window.containerItems() : []
        for (const s of Array.isArray(stacks) ? stacks : []) {
          if (got >= WITHDRAW || !ok()) break
          if (!s || !names.includes(s.name)) continue
          const n = Math.min(typeof s.count === 'number' ? s.count : 1, WITHDRAW - got)
          await window.withdraw(s.type, s.metadata, n)
          got += n
        }
      }, new Vec3(c.x, c.y, c.z), ok)
    } catch (_) { /* counted as none */ }
    console.log(`heal chest got=${got} at=${key3(c)}`)
    if (!got && alive(ctx, h, src, gen)) distrust(ctx, c) // that read proved wrong: not again until a newer one
    h.chests = (h.chests || 0) + 1
    if (h.src === src) h.src = null
  })()
}

// A borrow column near the body: surface grass/dirt with air above, dirt at
// depth 2 and 3, a solid floor under them, no liquid beside the shaft, no
// structure, plan or ledger entry. Nearest first.
function borrowColumn(bot, ctx, h) {
  if (typeof bot.dig !== 'function' || stock(bot, h).pool.stone < 2 || !roomForDirt(bot, ctx)) return null
  const f = bot.entity.position
  const fx = Math.floor(f.x); const fy = Math.floor(f.y); const fz = Math.floor(f.z)
  const minY = minWorkY(bot, ctx)
  const offs = []
  for (let dx = -BORROW_R; dx <= BORROW_R; dx++) for (let dz = -BORROW_R; dz <= BORROW_R; dz++) offs.push([dx, dz])
  offs.sort((a, b) => Math.hypot(...a) - Math.hypot(...b))
  for (const [dx, dz] of offs) {
    const x = fx + dx; const z = fz + dz
    let y = null
    for (let yy = fy + 3; yy >= fy - 4; yy--) {
      const b = bot.blockAt(new Vec3(x, yy, z)); const up = bot.blockAt(new Vec3(x, yy + 1, z))
      if (!b || !up) break
      if (!isAir(b) && isAir(up)) { y = yy; break }
    }
    if (y === null || y - 2 < minY || (h.borrowSkip && h.borrowSkip.has(`${x},${y},${z}`))) continue
    if (columnOk(bot, ctx, x, y, z, 0)) return { x, y, z }
  }
  return null
}

// A free slot or a dirt stack with room (the drop must land in the pack).
function roomForDirt(bot, ctx) {
  try {
    const pr = require('./packroom')
    if (pr.slotReserved(bot, ctx)) return false
    const items = bot.inventory.items() || []
    return items.length < 36 || items.some((s) => s && s.name === 'dirt' && s.count < (s.stackSize || 64))
  } catch (_) { return false }
}

// Column x,y,z still borrowable with its top `dug` cells already air (the
// flight re-checks before every dig: a marker or water may arrive meanwhile).
function columnOk(bot, ctx, x, y, z, dug) {
  const flat = require('./flat')
  const litter = require('../litter')
  const at = (yy) => bot.blockAt(new Vec3(x, yy, z))
  const head = at(y + 2); const floor = at(y - 3)
  if (!head || !isAir(head) || !floor || floor.boundingBox !== 'block' || isLiquid(floor)) return false
  const shaft = [y, y - 1, y - 2]
  for (let i = dug; i < 3; i++) { const b = at(shaft[i]); if (!b || !(i ? b.name === 'dirt' : /^(grass_block|dirt)$/.test(b.name))) return false }
  if (shaft.some((yy) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => { const b = bot.blockAt(new Vec3(x + ax, yy, z + az)); return !b || isLiquid(b) }))) return false
  const ledger = new Set((ctx.scars || []).map(key3))
  const cells = shaft.slice(dug).map((yy) => ({ x, y: yy, z }))
  if (cells.some((p) => ledger.has(key3(p)) || scars.reserved(ctx, p) || litter.planned(ctx, new Vec3(p.x, p.y, p.z), 'dirt'))) return false
  return !shaft.some((yy) => flat.structureNear(bot, x, yy, z))
}

function borrowLeg(bot, ctx, h) {
  const src = h.src
  const c = src.col
  const bp = bot.entity.position
  const { goals } = require('mineflayer-pathfinder')
  const on = Math.floor(bp.x) === c.x && Math.floor(bp.z) === c.z && Math.abs(bp.y - (c.y + 1)) < 0.6
  if (!walk(bot, ctx, h, key3(c), new goals.GoalBlock(c.x, c.y + 1, c.z), on)) return
  src.busy = Date.now()
  src.fight0 = ctx.fightId || null
  const gen = stepGen(ctx)
  const shaft = [0, 1, 2].map((d) => ({ x: c.x, y: c.y - d, z: c.z }))
  const before = packCount(bot).dirt || 0
  void (async () => {
    let why = null
    try {
      // shortcut: drops are picked up by standing in the shaft (dig below the feet); a missed drop stops the dig and the ledger heals the open cells.
      for (let i = 0; i < shaft.length; i++) {
        if (!alive(ctx, h, src, gen)) throw new Error('preempted')
        if (!columnOk(bot, ctx, c.x, c.y, c.z, i) || !roomForDirt(bot, ctx)) throw new Error('changed')
        const had = packCount(bot).dirt || 0
        const b = bot.blockAt(new Vec3(shaft[i].x, shaft[i].y, shaft[i].z))
        // Ledger the cut up front: scars.js only infers sky-open digs, an overhang would hide it. The refill drops it.
        scars.add(ctx, shaft[i], b.name, (bot.game && bot.game.dimension) || null, 'dig', Date.now())
        await bot.dig(b, undefined, undefined, undefined, undefined, { noSilk: true }) // grass must drop dirt
        await new Promise((r) => setTimeout(r, module.exports.PICKUP_MS))
        if ((packCount(bot).dirt || 0) <= had) throw new Error('no-pickup')
      }
      if (!alive(ctx, h, src, gen)) throw new Error('preempted')
      const s = stock(bot, h)
      const stone = () => { const n = ['cobblestone', ...STONE].find((w) => can(s, w)); if (!n) throw new Error('no-stone'); return take(s, n) }
      const wire = [stone(), stone(), 'dirt'].map((block, dy) => ({ dx: 0, dy, dz: 0, block }))
      h.fill = new Set(shaft.map(key3)) // litter.js: fills are not scaffold
      ctx.buildCellsInFlight = true
      try { await bot.buildCells('heal', shaft[2], wire) } finally { ctx.buildCellsInFlight = false }
      const open = shaft.filter((p) => { const b = bot.blockAt(new Vec3(p.x, p.y, p.z)); return !b || isAir(b) })
      if (open.length) why = `open=${open.length}`
    } catch (err) { why = (err && err.message) || 'failed' }
    const net = (packCount(bot).dirt || 0) - before
    console.log(`heal borrow dirt=${net >= 0 ? '+' : ''}${net} at=${key3(c)}${why ? ` why=${why}` : ''}`)
    h.borrows = (h.borrows || 0) + 1
    if (why) (h.borrowSkip || (h.borrowSkip = new Set())).add(key3(c))
    if (h.src === src) h.src = null
  })()
}

function withinReach(p, { e }) {
  return Math.hypot(e.x + 0.5 - p.x, e.y + 0.5 - p.y, e.z + 0.5 - p.z) <= REACH
}

// A goal over the bottom of a deep pit can route the crew under the yard.
function rimGoal(bot, e, grade) {
  const { GoalBlock } = require('mineflayer-pathfinder').goals
  const p = bot.entity.position
  const rims = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const q = new Vec3(e.x + dx, grade, e.z + dz)
    const floor = bot.blockAt(q.offset(0, -1, 0))
    if (!fullBlock(floor) || !['grass_block', 'dirt', ...STONE].includes(floor.name)) continue
    if (bot.blockAt(q)?.name === 'air' && bot.blockAt(q.offset(0, 1, 0))?.name === 'air') rims.push(q)
  }
  const dist = q => Math.hypot(q.x + 0.5 - p.x, q.z + 0.5 - p.z)
  const rim = rims.sort((a, b) => dist(a) - dist(b))[0]
  return rim && new GoalBlock(rim.x, rim.y, rim.z)
}

function finish(bot, ctx, h, gen, why) {
  if (h.approach) stopGoal(bot, ctx)
  const left = scars.due(bot, ctx).length
  console.log(`heal filled=${h.placed} left=${left} why=${why}`)
  // A source trip can end inside scars.due's LEFT_DIST of its target: no hold, the menu re-picks heal from elsewhere.
  // With pending holes but no support, stockpile can return the same load every tick.
  if (!h.placed && ((!h.chests && !h.borrows) || (left > 0 && why === 'no-floor'))) ctx.healHoldUntil = Date.now() + HOLD_MS
  stepDone(ctx, gen)
}

function heal(bot, ctx) {
  const gen = stepGen(ctx)
  const now = Date.now()
  const h = ctx.heal && ctx.heal.gen === gen ? ctx.heal : (ctx.heal = { gen, t0: now, placed: 0, why: null, ended: false })
  if (!Number.isFinite(h.dirt0)) h.dirt0 = packCount(bot).dirt || 0
  if (h.ended || ctx.buildCellsInFlight) return
  if (h.src && h.src.busy) {
    if (now - h.src.busy < SRC_MS) return
    h.src = null // a hung window/dig never wedges the step
  }
  if (h.stop || h.placed >= MAX_PLACED || now - h.t0 >= MAX_MS) { h.ended = true; return finish(bot, ctx, h, gen, h.stop ? h.why : 'budget') }
  let cells = plan(bot, ctx, h, MAX_PLACED - h.placed)
  if (h.approach && (!cells || key3(cells[0].e) !== h.approach)) {
    stopGoal(bot, ctx)
    h.approach = null
    h.walkRetry = null
  }
  if (!cells && source(bot, ctx, h)) return
  if (h.src) { stopGoal(bot, ctx); h.src = null }
  if (!cells) { h.ended = true; return finish(bot, ctx, h, gen, h.why || '-') }
  // Never send the builder across the map to a scar. It can tunnel through
  // a retired tower and leave more scaffold than the hole it fills.
  if (bot.pathfinder) {
    const p = bot.entity.position
    const near = cell => withinReach(p, cell)
    if (!near(cells[0])) {
      const { e } = cells[0]
      h.approach = key3(e)
      h.target = new Set([...(h.target || []), ...h.wait, ...cells.map(c => key3(c.e))])
      const key = `heal-fill:${h.approach}` + (cells[0].rim ? `:${key3(cells[0].rim)}` : '')
      if (ctx.lastGoalKey !== key || !bot.pathfinder.goal) {
        // A finished Baritone goal may still leave the repair out of reach.
        const feet = key3(p.floored())
        if (h.walkRetry?.key !== key || h.walkRetry.feet !== feet) h.walkRetry = { key, feet, tries: 0 }
        if (++h.walkRetry.tries > 4) {
          h.ended = true
          ctx.healHoldUntil = now + HOLD_MS
          return finish(bot, ctx, h, gen, 'approach-stalled')
        }
        const goal = cells[0].rim || new (require('mineflayer-pathfinder').goals.GoalNear)(e.x, e.y + 1, e.z, 2)
        goal.tidyWalk = true
        require('../body').claimBody(bot, ctx, (ctx.body && ctx.body.owner) || 'work', { noEditWalk: true })
        require('./util').issueGoal(bot, ctx, goal, key, false)
      }
      return
    }
    if (h.approach) { stopGoal(bot, ctx); h.approach = null; h.walkRetry = null }
    const far = cells.findIndex(c => !near(c))
    if (far > 0) cells = cells.slice(0, far)
  }
  if (cells[0].till) {
    const { e } = cells[0]
    const p = new Vec3(e.x, e.y, e.z)
    const hoe = bot.inventory.items().find(i => i.name.endsWith('_hoe'))
    ctx.buildCellsInFlight = true
    Promise.resolve().then(() => bot.equip(hoe, 'hand')).then(async () => {
      if (stepGen(ctx) !== gen || ctx.paused || ctx.step !== 'heal' || !ctx.scars?.includes(e) ||
          (e.dim && bot.game?.dimension !== e.dim)) return
      const soil = tillableSoil(bot, p)
      if (!soil) return
      await bot.activateBlock(soil)
      if (bot.blockAt(p)?.name === 'farmland') drop(ctx, e, 'tilled')
      else { h.stop = true; h.why = 'await-till' }
    }).catch(() => { h.stop = true; h.why = 'hoe-failed' }).finally(() => { ctx.buildCellsInFlight = false })
    return
  }
  h.fill = new Set(cells.map(({ e }) => `${e.x},${e.y},${e.z}`)) // litter.js: fills are not scaffold
  if (!said) {
    said = true
    try { bot.chat('on my own: filling holes near the castle') } catch (_) { /* chat best-effort */ }
  }
  const origin = { x: Math.min(...cells.map((c) => c.e.x)), y: Math.min(...cells.map((c) => c.e.y)), z: Math.min(...cells.map((c) => c.e.z)) }
  const wire = cells.map(({ e, block }) => ({ dx: e.x - origin.x, dy: e.y - origin.y, dz: e.z - origin.z, block }))
  const landed = (c) => { const b = bot.blockAt(new Vec3(c.e.x, c.e.y, c.e.z)); return !!b && b.name === c.block }
  const settle = (failed) => {
    ctx.buildCellsInFlight = false
    let n = 0
    for (const c of cells) {
      if (landed(c)) {
        n++
        if (c.anchored) console.log(`heal surface at=${key3(c.e)} block=${c.block} support=side`)
        if (c.e.cause === 'escape' && c.e.name === 'farmland') {
          h.target = new Set([...(h.target || []), key3(c.e)])
          continue
        }
        const i = (ctx.scars || []).indexOf(c.e); if (i >= 0) ctx.scars.splice(i, 1) // blockUpdate may lag
      }
      else if (failed || (packCount(bot)[c.block] || 0) > 0) strike(ctx, c.e, failed || 'refused')
    }
    h.placed += n
    if (n) ctx.progressMarks = (ctx.progressMarks || 0) + n
  }
  ctx.buildCellsInFlight = true
  try {
    // Only an attempted batch strikes (refused on resolve, or the stall
    // watchdog); busy/bridge errors end the step without a strike.
    bot.buildCells('heal', origin, wire).then(() => settle(null), (err) => {
      const why = (err && err.message) || 'build-failed'
      if (why === 'build-preempted') { ctx.buildCellsInFlight = false; return }
      if (why === 'build-stall') return settle(why)
      ctx.buildCellsInFlight = false
      h.why = why
      h.stop = true // end the step next tick
    })
  } catch (err) {
    ctx.buildCellsInFlight = false
    h.why = 'build-failed'
    h.stop = true
  }
}

function healFeasible(facts, bot, ctx, now = Date.now()) {
  return healWhy(facts, bot, ctx, now) === null
}

// null = feasible, else the menu reason.
function healWhy(facts, bot, ctx, now = Date.now()) {
  if (!bot || typeof bot.buildCells !== 'function') return 'heal: v2 body only'
  if (!facts || facts.time !== 'day') return 'heal: waiting for daylight'
  if (require('../vetoes').castleFirst(ctx, 'heal')) return 'heal: castle comes first'
  if (ctx.healHoldUntil && now < ctx.healHoldUntil) return 'heal: nothing fillable right now'
  const due = scars.due(bot, ctx).filter(workHeight(bot, ctx))
  if (!due.length) return 'heal: no holes to fill'
  if (due.some(e => e.cause === 'escape' && e.name === 'farmland' &&
      tillableSoil(bot, new Vec3(e.x, e.y, e.z))) &&
      bot.inventory.items().some(i => i.name.endsWith('_hoe'))) return null
  const tile = due.some(e => e.cause === 'escape' && e.name === 'deepslate_tiles')
  if (tile && (packCount(bot).deepslate_tiles || fillChest(bot, ctx, ['deepslate_tiles']))) return null
  if (!anyStock(bot) && !fillChest(bot, ctx, ANY)) return 'heal: no fill blocks'
  return null
}

module.exports = heal
module.exports.healFeasible = healFeasible
module.exports.healWhy = healWhy
module.exports._reset = () => { said = false }
module.exports.MAX_PLACED = MAX_PLACED
module.exports.MAX_MS = MAX_MS
module.exports.PICKUP_MS = PICKUP_MS // tests set 0
