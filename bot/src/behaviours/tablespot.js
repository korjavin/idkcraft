'use strict'

// Discover, place and recover crafting stations. Build reads are deferred.

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { clearGoal, issueGoal, isOwnStoragePlacement } = require('./util')
const { isFinished } = require('../step')
const { TABLE_REACH } = require('../budget')

// idkcraft-ajoe: a home table 113 blocks off (or one whose walk already
// failed today) kept equip walking/failing table-unreachable for hours
// while the pack could have funded a table of its own. Past this range
// (or after that failure) the bot crafts one in the 2x2 and places it
// beside itself — at most once per MC day, so the world is not littered.
const FAR_TABLE = 32
// Placement-replaceable flora (idkcraft-u07s revmux 02 core-1): the ONLY
// non-air cells vanilla Java overwrites when a placement targets them.
// NOT build.js REPLACEABLE: that list means "the place flow may break
// these first" and includes flowers and torches, which vanilla placement
// REFUSES (BlockPlaceContext.canPlace is false — the click dies and the
// pick fails). Those read as occupied, as before.
const PLACE_OVER = new Set([
  'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow',
  'vine', 'glow_lichen', 'leaf_litter', 'bush', 'short_dry_grass',
  'tall_dry_grass',
])

function itemsOf(bot) {
  try {
    const items = bot.inventory && typeof bot.inventory.items === 'function' && bot.inventory.items()
    return Array.isArray(items) ? items : []
  } catch (_) {
    return []
  }
}

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function dayOf(bot) {
  try {
    const d = bot && bot.time && bot.time.day
    return typeof d === 'number' ? d : 0
  } catch (_) { return 0 }
}

function tableFar(bot, ctx, bp, t) {
  try {
    if (dist3(bp, t) > (ctx && ctx.craftanyLocal ? TABLE_REACH : FAR_TABLE)) return true // vmzq.37 buried rearm
    return unreachableToday(bot, ctx, t)
  } catch (_) { return false }
}

function unreachableToday(bot, ctx, pos) {
  const u = ctx?.equipTableUnreachable
  return !!u && u.day === dayOf(bot) && u.x === pos.x && u.y === pos.y && u.z === pos.z
}

// Castle residence workbench (g0z.30): a carried table goes to the
// descriptor's table cell (the storeroom, off every plan cell) while the
// bot is at its castle — loaded, free, solid floor, not refused before.
// Elsewhere (or once its walk stalls) the roadside scan below places it.
function castleTableSpot(bot, ctx, bp, skip) {
  try {
    const home = ctx && ctx.home
    if (!home || home.kind !== 'castle' || !home.site) return null
    const t = require('../residence').of(home).table(home)
    if (skip.has(`${t.x},${t.y},${t.z}`) || dist3(bp, t) > FAR_TABLE) return null
    const cell = bot.blockAt(t)
    const below = bot.blockAt(new Vec3(t.x, t.y - 1, t.z))
    if (!cell || !below || !below.position || below.name === 'air') return null
    if (below.boundingBox != null && below.boundingBox !== 'block') return null
    if (cell.name !== 'air' && cell.name !== 'cave_air' && cell.name !== 'void_air') return null
    return { at: new Vec3(t.x, t.y, t.z), below }
  } catch (_) { return null }
}

function rememberRoadsideTable(ctx, at) {
  const prior = ctx.roadsideTable
  if (process.env.BOT_BODY === 'baritone' && prior && !prior.dug &&
      (prior.x !== at.x || prior.y !== at.y || prior.z !== at.z)) {
    const pending = ctx.pendingTables ||= []
    pending.push(prior)
    if (pending.length > 16) pending.shift()
  }
  ctx.roadsideTable = { x: at.x, y: at.y, z: at.z, used: Date.now(), step: ctx.step }
}

// Use a standing station or place one from the pack. A null result means
// the bot is walking into reach. Failures reject so callers can retry or yield.
function tableFor(bot, ctx, { local = false, active = null, allowDig = true, skipTables = null } = {}) {
  const nope = (why) => Promise.reject(new Error(why))
  const bp = bot.entity && bot.entity.position
  // Named sites (idkcraft-u07s): the log says which leg failed — pos (no
  // body position), item (no table anywhere to place), ref (a carried
  // table with no viable neighbour cell). The spot verdicts are transient
  // (fail() does not day-latch them); only no-table-item latches.
  if (!bp) return nope('no-table-pos')
  const st = (ctx.equip && typeof ctx.equip === 'object') ? ctx.equip : (ctx.equip = {})
  const tableItem = itemsOf(bot).find((i) => i && i.name === 'crafting_table')
  const station = tableStation(bot, ctx, {
    local,
    far: !tableItem,
    retryUnreachable: true,
    retractClaim: true,
    skipTables,
  })
  const { pos: tablePos, block: tableBlock } = station || {}
  if (tablePos) {
    // Reach AND sight (neuc.50 rig): a ditch table in reach but out of
    // sight resolved here and safeCraft threw table-out-of-sight every
    // pick — no pickaxe for 35 min. The walk ends on a seeing cell
    // (the craftany/door shape).
    if (tableUsable(bot, tableBlock, tablePos)) {
      st.walkWaits = 0
      const r = ctx.roadsideTable
      if (r && r.x === tablePos.x && r.y === tablePos.y && r.z === tablePos.z) r.used = Date.now()
      return Promise.resolve({ block: tableBlock, pos: tablePos })
    }
    const key = `equip-table:${tablePos.x},${tablePos.y},${tablePos.z}`
    if (key !== ctx.lastGoalKey && bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
      issueGoal(bot, ctx, tableGoal(bot, tablePos), key, false)
    }
    st.walkWaits = (st.walkWaits || 0) + 1
    // Walking that never arrives is a stall, not progress: fail so the
    // menu holds us instead of idling here forever.
    if (st.walkWaits > 20) {
      // ajoe: remember the dead walk for the day — the next pick crafts
      // and places its own table instead of re-walking for hours.
      try { ctx.equipTableUnreachable = { day: dayOf(bot), x: tablePos.x, y: tablePos.y, z: tablePos.z } } catch (_) { /* best-effort */ }
      return nope('table-unreachable')
    }
    return Promise.resolve(null) // walking: retry on a later tick
  }
  if (!tableItem || typeof bot.placeBlock !== 'function' || !bot.blockAt) return nope('no-table-item')
  // Beside the body, not under it: the feet cell collides with the bot and
  // the server rejects the placement. First free neighbour with solid
  // ground wins.
  const bx = Math.floor(bp.x)
  const by = Math.floor(bp.y)
  const bz = Math.floor(bp.z)
  // Refused spots (idkcraft-vmzq.20): a server-refused placement eats the
  // table item, and the deterministic scan re-picks the identical cell on
  // every pick — rig cycle 5 burned its whole window in a
  // craft→equip-fail loop on one cell. Refused cells sort last (a later
  // success clears the set: the area places again), so the next pick tries
  // the next neighbour instead of re-burning — but a refused cell is still
  // attempted when nothing else is viable, keeping the TABLE_TRIES
  // contract (transient refusals in a one-cell world retry like before).
  if (!(ctx.equipTableSkip instanceof Set)) {
    try { ctx.equipTableSkip = new Set() } catch (_) { /* skip best-effort */ }
  }
  const skip = ctx.equipTableSkip instanceof Set ? ctx.equipTableSkip : new Set()
  let ref = null
  let at = null
  let fallback = null
  const repair = repairBenchLeg(bot, ctx)
  const allowed = p => !repair || require('../castle').onSite(ctx.castle, p, 6)
  const castleSpot = castleTableSpot(bot, ctx, bp, skip)
  if (castleSpot && allowed(castleSpot.at) && (!local || dist3(bp, castleSpot.at) <= TABLE_REACH)) {
    const k = `${castleSpot.at.x},${castleSpot.at.y},${castleSpot.at.z}`
    if (dist3(bp, castleSpot.at) > TABLE_REACH) {
      const key = `equip-castle-table:${k}`
      if (key !== ctx.lastGoalKey && bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
        issueGoal(bot, ctx, new goals.GoalNear(castleSpot.at.x, castleSpot.at.y, castleSpot.at.z, 2), key, false)
      }
      st.castleTableWaits = (st.castleTableWaits || 0) + 1
      if (st.castleTableWaits <= 20) return Promise.resolve(null) // walking in
      try { skip.add(k) } catch (_) { /* skip best-effort */ } // stalled: roadside from here
    } else {
      ref = castleSpot.below
      at = castleSpot.at
    }
    st.castleTableWaits = 0
  }
  // Ledge stance (idkcraft-gfgx, lay rig): the builder stood on a 1-wide
  // castle wall top, every neighbour open air with no floor, and failed
  // no-table-ref 6/6 with the table in the pack. Last resort: the open cell
  // beside the block under our feet, placed against that block's side.
  let face = new Vec3(0, 1, 0)
  let ledge = null
  let head = null
  let under // read lazily: only a floorless neighbour needs it
  const underSolid = () => {
    if (under === undefined) {
      try { under = bot.blockAt(new Vec3(bx, by - 1, bz)) } catch (_) { under = null }
    }
    return !!(under && under.position && under.name && under.name !== 'air' && under.boundingBox === 'block')
  }
  for (const [dx, dz] of (ref ? [] : [[1, 0], [-1, 0], [0, 1], [0, -1]])) {
    const tried = skip.has(`${bx + dx},${by},${bz + dz}`)
    let below = null
    let cell = null
    try {
      below = bot.blockAt(new Vec3(bx + dx, by - 1, bz + dz))
      cell = bot.blockAt(new Vec3(bx + dx, by, bz + dz))
    } catch (_) { below = null; cell = null }
    // The feet-level cell above it stays open: the table's top is in sight.
    if (!ledge && below && below.position && AIRISH.has(below.name) && allowed(below.position) &&
        (!cell || AIRISH.has(cell.name) || PLACE_OVER.has(cell.name)) && underSolid() &&
        !skip.has(`${bx + dx},${by - 1},${bz + dz}`) && !spotBlocked(bot, ctx, bx + dx, by - 1, bz + dz)) {
      ledge = { at: new Vec3(bx + dx, by - 1, bz + dz), face: new Vec3(dx, 0, dz) }
    }
    // Canopy stance (gfgx, 90-min castle rig, master and branch): the first
    // kit's equip ran up a tree with every feet-level neighbour leaves/log
    // and failed no-table-ref. Then the table sits on top of that block, in
    // the open head-level cell (eye-level, in sight).
    if (!head && cell && cell.position && cell.name && !AIRISH.has(cell.name) && cell.boundingBox === 'block' &&
        !skip.has(`${bx + dx},${by + 1},${bz + dz}`) && !spotBlocked(bot, ctx, bx + dx, by + 1, bz + dz)) {
      let up = null
      try { up = bot.blockAt(new Vec3(bx + dx, by + 1, bz + dz)) } catch (_) { up = null }
      if (up && up.name && (AIRISH.has(up.name) || PLACE_OVER.has(up.name)) && allowed({ x: bx + dx, y: by + 1, z: bz + dz })) {
        head = { ref: cell, at: new Vec3(bx + dx, by + 1, bz + dz) }
      }
    }
    if (!below || !below.position || !below.name || below.name === 'air') continue
    // Solid footing only: water, snow and flora are non-air but take no
    // placement (the packet dies and the item with it). Fail-open on an
    // unknown shape — old test doubles carry no boundingBox.
    if (below.boundingBox != null && below.boundingBox !== 'block') continue
    // Flora takes a placement (idkcraft-u07s revmux 01 core-1): the server
    // replaces grass and its kin, so a grassy neighbour is a free spot,
    // not an occupied one — in the woods all four neighbours are flora and
    // the strict air check failed every pick with the table in the pack.
    // cave_air/void_air are air-likes.
    if (cell && cell.name && cell.name !== 'air' && cell.name !== 'cave_air' && cell.name !== 'void_air' &&
        !PLACE_OVER.has(cell.name)) continue
    // Bedroom cells are never table spots (idkcraft-4nx: a roadside table on
    // B-foot blocked the bed, which fails loud by design). Reads the
    // bedfacts leaf (oqul.13); unreadable reads as placeable.
    if (!allowed({ x: bx + dx, y: by, z: bz + dz }) || spotBlocked(bot, ctx, bx + dx, by, bz + dz)) continue
    if (tried) {
      if (!fallback) fallback = below
      continue
    }
    ref = below
    at = new Vec3(below.position.x, below.position.y + 1, below.position.z)
    break
  }
  if (!ref && ledge) { // a fresh ledge cell beats re-burning a refused one
    ref = under
    at = ledge.at
    face = ledge.face
  }
  if (!ref && head) {
    ref = head.ref
    at = head.at
  }
  if (!ref && fallback) {
    ref = fallback
    at = new Vec3(fallback.position.x, fallback.position.y + 1, fallback.position.z)
  }
  let digCell = null
  if (!ref) { // pit/tunnel/wall-side stance: widen to any reachable floor, dig one out last
    const sp = stationSpot(bot, ctx, bp, skip, allowed)
    if (sp && (allowDig || !sp.dig)) { ref = sp.ref; at = sp.at; digCell = sp.dig || null }
  }
  if (!ref) return nope('no-table-ref')
  // Only a surface spot in the yard or its approach may host a repair
  // bench. Check the actual placement, not just the bot's feet.
  if (!allowed(at) || (repair && digCell)) return nope('no-table-ref')
  // mineflayer places the HELD item: hold the table or a planks block lands
  // (and reads truthy) where the table should be.
  let expired = false
  const canPlace = () => !expired && (!active || active())
  const run = async () => {
    if (!canPlace()) return null
    if (digCell) await bot.dig(digCell)
    if (!canPlace()) return null
    if (process.env.BOT_BODY === 'baritone' && typeof bot.equip === 'function') {
      // Digging can swap hotbar slots. Re-read the pack on each attempt.
      for (let attempt = 0; attempt < 2 && bot.heldItem?.name !== 'crafting_table'; attempt++) {
        const item = itemsOf(bot).find(i => i?.name === 'crafting_table')
        if (!item) break
        try {
          await bot.equip(item, 'hand')
        } catch (err) {
          if (attempt && bot.heldItem?.name !== 'crafting_table') throw err
        }
        if (!canPlace()) return null
      }
    } else if (typeof bot.equip === 'function') {
      try {
        await bot.equip(tableItem, 'hand')
      } catch (_) { /* held already or bust: placement decides */ }
    }
    if (!canPlace()) return null
    if (process.env.BOT_BODY === 'baritone') {
      // Another builder can finish placing while we equip.
      const shared = tableStation(bot, ctx, { local: true })
      if (shared) return shared
      if (bot.heldItem?.name !== 'crafting_table') throw new Error('table-equip')
    }
    try {
      await bot.placeBlock(ref, face)
    } catch (err) {
      // The item is eaten with the refusal: never re-try this cell (the
      // scan above skips it next pick).
      try {
        skip.add(`${at.x},${at.y},${at.z}`)
        console.log(`equip table spot ${at.x} ${at.y} ${at.z} refused, skipping`)
      } catch (_) { /* skip best-effort */ }
      throw err
    }
    let block = null
    try { block = bot.blockAt(at) } catch (_) { block = null }
    if (!block || block.name !== 'crafting_table') {
      // Mislanded (or a lost update): same no-retry rule — a neighbour is
      // cheaper than a second table on a cell that mislands deterministically.
      try { skip.add(`${at.x},${at.y},${at.z}`) } catch (_) { /* skip best-effort */ }
      throw new Error('table-place')
    }
    try { skip.clear() } catch (_) { /* skip best-effort */ }
    // Claim the placed station (craft-step contract, read by tablePlaced
    // in goalFacts): the menu stops rebuilding tables from planks while we
    // arm. Build overwrites the home claim with its own site table when it
    // lands one.
    // Claim the station WITHOUT touching ctx.home.table: build claims
    // its blueprint cell only while unset, so a roadside write would shadow
    // the site table forever and the house never finishes (revmux round-1).
    try {
      // Vec3, not plain (h9z): every consumer blockAt()s the claim and
      // prismarine-world calls pos.floored() — a plain claim throws and
      // reads as no station (craft then rebuilds a second table).
      st.tablePos = new Vec3(at.x, at.y, at.z)
      ctx.claimedTable = new Vec3(at.x, at.y, at.z)
      // The castle residence's own station (no build claims it there).
      if (castleSpot && ref === castleSpot.below) ctx.home.table = new Vec3(at.x, at.y, at.z)
      else rememberRoadsideTable(ctx, at) // reclaimTable picks it back up
    } catch (_) { /* claim best-effort */ }
    return { block, pos: at }
  }
  // A hung placement must not wedge the menu (see the in-flight stickiness
  // in decide()): time out into the loud failure instead.
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new Error('table-timeout')) }, 15000)
    timer?.unref?.()
  })
  return Promise.race([run(), timeout]).finally(() => clearTimeout(timer))
}

// g0z.40: a table use is a block use, honoured only with the table in sight
// - the castle kitchen sits within reach 4 of the storeroom table through
// the x=15 partition, the use went through the wall and the server ignored
// it (20 s windowOpen timeouts, rig panes 16/44). The ray mirrors
// activateBlock: eye to the block centre (the point it aims at).
function seenFrom(world, eye, p) {
  try {
    const dir = new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5).minus(eye)
    const hit = world.raycast(eye, dir.normalize(), dir.norm() + 1)
    return !hit || (hit.position.x === p.x && hit.position.y === p.y && hit.position.z === p.z)
  } catch (_) {
    return true // unreadable (mocks, unloaded column): the craft decides
  }
}

// The body eye, or the eye over its cell centre — the point GoalSeeTable
// ended the walk on (the pathfinder stops up to 0.35 off centre; revmux 03).
function tableInSight(bot, table) {
  try {
    const e = bot.entity
    const h = e.eyeHeight || 1.62
    if (seenFrom(bot.world, e.position.offset(0, h, 0), table.position)) return true
    const c = e.position.floored()
    return seenFrom(bot.world, new Vec3(c.x + 0.5, c.y + h, c.z + 0.5), table.position)
  } catch (_) {
    return true
  }
}

// Reach + sight: the one usable-table predicate for the walking callers.
function tableUsable(bot, table, pos) {
  const bp = bot.entity && bot.entity.position
  return !!bp && dist3(bp, pos) <= TABLE_REACH && tableInSight(bot, table)
}

// The walk into a usable spot: the old GoalNear 3 range, ending only on a
// cell the same eye-to-centre ray sees the table from (revmux 02: a face
// ray would end where the predicate refuses — v2 house, furnace beside the
// table). Range 3 on node ints keeps the body within TABLE_REACH.
class GoalSeeTable extends goals.GoalNear {
  constructor(world, pos) {
    super(pos.x, pos.y, pos.z, 3)
    this.world = world
    this.pos = { x: pos.x, y: pos.y, z: pos.z }
  }

  isEnd(node) {
    return super.isEnd(node) && seenFrom(this.world, new Vec3(node.x + 0.5, node.y + 1.62, node.z + 0.5), this.pos)
  }
}

function tableGoal(bot, pos) {
  return new GoalSeeTable(bot.world, pos)
}

function readTableCell(bot, p) {
  try { return bot.blockAt(new Vec3(p.x, p.y, p.z)) } catch (_) { return null }
}

function nearbyTablePositions(bot, bp, range) {
  try {
    const id = bot.registry.blocksByName.crafting_table.id
    return (bot.findBlocks({ matching: id, maxDistance: range, count: 8 }) || [])
      .filter((pos) => dist3(bp, pos) <= range)
      .sort((a, b) => dist3(bp, a) - dist3(bp, b))
  } catch (_) { return [] }
}

// Use the castle grade throughout the fetch. The route can take the bot
// outside the walls or downhill without making a cave bench a good target.
function repairBenchLeg(bot, ctx) {
  const f = ctx?.castleFetch
  const st = ctx?.castle
  if (ctx?.step !== 'castlefetch' || (f?.kind !== 'fence' && f?.kind !== 'gate') ||
      st?.phase !== 'complete' || st.parked || !Number.isFinite(st.site?.y) || !bot.entity?.position) return null
  return f
}

// Shared by planning and execution so a table found in the world can
// satisfy a recipe even when there is no table item or remembered claim.
function tableStation(bot, ctx, {
  local = false, far = true, retryUnreachable = false, retractClaim = false, holedFallback = false, skipTables = null,
} = {}) {
  const bp = bot.entity?.position
  const build = require('./build')
  // Self-supply runs between castle steps, with no active step key.
  const selfSupply = !ctx?.step && ctx?.bring?.self && ctx.bring.by === 'self'
  const prepCraft = (ctx?.step === 'castlefetch' || ctx?.step === 'equip' || selfSupply) &&
    process.env.BOT_BODY === 'baritone' && ctx.castle?.fleetProject && ctx.castle.phase === 'prep' && !ctx.castle.parked
  local ||= !!ctx?.craftanyLocal || (prepCraft && selfSupply && itemsOf(bot).some(i => i?.name === 'crafting_table'))
  const claims = [
    ctx?.home?.table, ctx?.equip?.tablePos, ctx?.claimedTable,
    build.houseTableAt(bot, ctx?.home),
  ]
  const repair = repairBenchLeg(bot, ctx)
  // Slope changes can flip the preferred bench every tick. Keep the active
  // bread walk while eligible, but still let any usable table win immediately.
  const walkingKey = ctx?.step === 'foodRecovery' && ctx.craftany?.foodTableKey?.(bot.pathfinder?.goal)
  let walking = null
  let exposed = null
  let nearby = null
  let distant = null
  let holed = null
  const seen = new Set()
  const check = (pos) => {
    if (!pos || typeof pos.x !== 'number') return null
    const key = `${pos.x},${pos.y},${pos.z}`
    if (seen.has(key)) return null
    seen.add(key)
    const block = readTableCell(bot, pos)
    if (block?.name !== 'crafting_table') {
      // An unloaded chunk leaves the claim intact.
      const claim = ctx?.claimedTable
      if (retractClaim && block && claim?.x === pos.x && claim.y === pos.y && claim.z === pos.z) delete ctx.claimedTable
      return null
    }
    const station = { block, pos }
    if (tableUsable(bot, block, pos)) return station
    if ((repair || prepCraft) && pos.y < ctx.castle.site?.y - 3) return null
    if (local || (skipTables && (skipTables.has(key) || unreachableToday(bot, ctx, pos)))) return null
    if (build.entranceHoled(bot, ctx, pos)) {
      if (holedFallback) holed ||= station
      return null
    }
    if (bp && !tableFar(bot, ctx, bp, pos)) {
      if (key === walkingKey) walking = station
      // Tidy and patch may have capped a buried bench. Prefer one
      // with room on top at our level, retaining side access as fallback.
      if (ctx?.step === 'foodRecovery' && process.env.BOT_BODY === 'baritone' &&
          Math.abs(pos.y + 1 - bp.y) <= 2 && (!exposed || dist3(bp, pos) < dist3(bp, exposed.pos)) &&
          [1, 2].every(dy => readTableCell(bot, { ...pos, y: pos.y + dy })?.name === 'air')) exposed = station
      if (!nearby || dist3(bp, pos) < dist3(bp, nearby.pos)) nearby = station
    } else if (far && (retryUnreachable || !unreachableToday(bot, ctx, pos))) {
      if (key === walkingKey) walking = station
      distant ||= station
    }
    return null
  }
  for (const pos of claims) {
    const ready = check(pos)
    if (ready) return ready
  }
  if (bp) {
    for (const pos of nearbyTablePositions(bot, bp, local ? TABLE_REACH : FAR_TABLE)) {
      const ready = check(pos)
      if (ready) return ready
    }
  }
  return walking || exposed || nearby || distant || holed
}

// A one-wide corridor or ledge can have only one level exit. Count only
// loaded cells and require floor and headroom on the obstructed side.
function blocksOnlyExit(bot, bp, pos) {
  const dx = pos.x - Math.floor(bp.x)
  const dz = pos.z - Math.floor(bp.z)
  const y = Math.floor(bp.y)
  if (Math.abs(dx) + Math.abs(dz) !== 1 || pos.y < y || pos.y > y + 1) return false
  const x = Math.floor(bp.x)
  const z = Math.floor(bp.z)
  const clear = (b) => b && (AIRISH.has(b.name) || PLACE_OVER.has(b.name))
  const floor = (b) => b && b.boundingBox === 'block'
  const read = (x, y, z) => readTableCell(bot, { x, y, z })
  if (!floor(read(pos.x, y - 1, pos.z)) || !clear(read(pos.x, y + (pos.y === y ? 1 : 0), pos.z))) return false
  // With room to jump, a feet-level table can serve as a step.
  if (pos.y === y && clear(read(x, y + 2, z)) && clear(read(pos.x, y + 2, pos.z))) return false
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([ox, oz]) => {
    if (ox === dx && oz === dz) return true
    const sx = x + ox
    const sz = z + oz
    const feet = read(sx, y, sz)
    const head = read(sx, y + 1, sz)
    const ground = read(sx, y - 1, sz)
    const above = read(sx, y + 2, sz)
    if (!feet || !head || !ground || !above || ground.boundingBox == null) return false
    const step = clear(feet) && floor(ground)
    const jump = floor(feet) && clear(above)
    return !clear(head) || (!step && !jump)
  })
}

function sharedBench(ctx, pos) {
  return require('../castle').anyCastle(ctx, st => {
    const t = require('../residence').CASTLE.table({ ...st, castle: st })
    return t && pos.equals(t)
  })
}

function peerUsing(bot, pos) {
  return Object.values(bot.players || {}).some(p => p?.entity && p.entity !== bot.entity &&
    (!bot.username || p.username !== bot.username) && p.entity.position?.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= TABLE_REACH + 1)
}

// Pick a roadside table back up once no craft has used it for RECLAIM_IDLE_MS
// (one table rides in the pack instead of one left per craft). A home/castle
// table is never ctx.roadsideTable. True while it owns the tick.
const RECLAIM_IDLE_MS = 10000
function reclaimTable(bot, ctx, now = Date.now()) {
  const portable = process.env.BOT_BODY === 'baritone'
  const here = bot.entity?.position
  const prior = ctx?.roadsideTable
  if (portable && here && !ctx.reclaimInFlight && ctx?.pendingTables?.length &&
      (!prior || (!prior.dug && dist3(here, prior) > 5))) {
    const i = ctx.pendingTables.findIndex(p => dist3(here, p) <= 4)
    if (i >= 0) {
      ctx.roadsideTable = ctx.pendingTables.splice(i, 1)[0]
      if (prior) ctx.pendingTables.push(prior)
    }
  }
  const r = ctx && ctx.roadsideTable
  if (!r) return false
  try {
    const bp = bot.entity && bot.entity.position
    if (!bp) return false
    if (ctx.reclaimInFlight) return now - r.digStarted < 15000
    if (now < r.retryAt) return false
    if (ctx.equipInFlight || ctx.craftInFlight || ctx.gearInFlight || ctx.furnaceInFlight ||
        ctx.placeInFlight || ctx.buildCellsInFlight || ctx.farmBuilderFlight || ctx.acquire?.buildChestBusy || ctx.craftany || bot.currentWindow) return false
    const count = itemsOf(bot).reduce((n, i) => n + (i?.name === 'crafting_table' ? i.count || 1 : 0), 0)
    const pos = new Vec3(r.x, r.y, r.z)
    const d = dist3(bp, { x: r.x + 0.5, y: r.y, z: r.z + 0.5 })
    if (r.dug) {
      // Walk onto the drop; give up after 15 s or once it is in the pack.
      if (count > (r.before || 0) || now - r.dug > 15000) {
        if (portable) {
          if (r.walked && ctx.lastGoalKey === `reclaim-table:${r.x},${r.y},${r.z}`) clearGoal(bot, ctx)
          console.log(`table reclaim result=${count > r.before ? 'collected' : 'missed'} at=${r.x},${r.y},${r.z}`)
        }
        ctx.roadsideTable = null
        return false
      }
      // Delayed ticks after digging can consume the whole walk window.
      // Start it on the first free tick nearby, within the original 15 s cap.
      if (portable && d <= 5 && Math.abs(bp.y - r.y) <= 1) {
        if (r.pickupStarted == null && !bot.pathfinder?.goal) r.pickupStarted = now
        if (r.pickupStarted == null || now - r.pickupStarted >= 3000) return false
        const key = `reclaim-table:${r.x},${r.y},${r.z}`
        if (d > 1 && !r.walked && bot.pathfinder && !bot.pathfinder.goal) {
          r.walked = true
          // A drop on carpet lands one feet cell below the former table.
          const below = bot.blockAt(pos.offset(0, -1, 0))
          const y = below?.name?.endsWith('_carpet') ? r.y - 1 : r.y
          // A table fits under a one-block ceiling. The player can only reach the drop from beside it.
          const ceiling = bot.blockAt(new Vec3(r.x, y + 1, r.z))
          const range = ceiling?.boundingBox === 'block' ? 1 : 0
          issueGoal(bot, ctx, new goals.GoalNear(r.x, y, r.z, range), key, false)
        }
        return !bot.pathfinder?.goal || ctx.lastGoalKey === key
      }
      if (portable) return false
      // One walk issue only: the tick's behaviour owns the goal after that.
      if (d > 1.5 && !r.walked) { r.walked = true; issueGoal(bot, ctx, new goals.GoalNear(r.x, r.y, r.z, 0), `reclaim-table:${r.x},${r.y},${r.z}`, false) }
      return false
    }
    const b = bot.blockAt(pos)
    if (b && b.name !== 'crafting_table') { ctx.roadsideTable = null; return false }
    if (!b || d > 4.5 || typeof bot.dig !== 'function' || !require('./build').movableTable(bot, ctx, b)) return false
    const blocking = blocksOnlyExit(bot, bp, pos)
    const departing = portable && (r.step !== ctx.step || d > 2.5 || isFinished(ctx.stepStatus))
    if (!blocking && (now - (r.used || 0) < (departing ? 0 : RECLAIM_IDLE_MS) || (!portable && count))) return false
    const safe = () => {
      const current = bot.blockAt(pos)
      return ctx.roadsideTable === r && !bot.currentWindow && !ctx.craftany && !ctx.craftInFlight &&
        current?.name === 'crafting_table' && isOwnStoragePlacement(bot, ctx, current) &&
        !sharedBench(ctx, pos) && !peerUsing(bot, pos) && require('./build').movableTable(bot, ctx, current) &&
        tableUsable(bot, current, pos) && !(Math.floor(bot.entity.position.x) === pos.x &&
          Math.floor(bot.entity.position.z) === pos.z && bot.entity.position.y >= pos.y + 1)
    }
    if (portable && (!bot.supportsGuardedDig || bot.targetDigBlock || !Number.isSafeInteger(b.stateId) || !safe() || (bot.inventory.emptySlotCount?.() === 0 &&
        !itemsOf(bot).some(i => i?.name === 'crafting_table' && i.count < 64)))) return false
    r.before = count
    clearGoal(bot, ctx)
    r.digStarted = now
    ctx.reclaimInFlight = true
    try { console.log(`table reclaim at ${r.x},${r.y},${r.z}`) } catch (_) { /* log best-effort */ }
    void Promise.resolve().then(async () => {
      if (portable && !safe()) return
      if (portable) await bot.dig(b, undefined, undefined, safe, { expectedStateId: b.stateId, dimension: bot.game.dimension, consume: safe })
      else await bot.dig(b)
      const same = p => p && p.x === r.x && p.y === r.y && p.z === r.z
      if (same(ctx.claimedTable)) delete ctx.claimedTable
      if (same(ctx.equip?.tablePos)) ctx.equip.tablePos = null
      r.dug = Date.now()
    }).catch(() => { r.used = Date.now(); r.step = ctx.step; r.retryAt = r.used + RECLAIM_IDLE_MS })
      .finally(() => { ctx.reclaimInFlight = false })
    return true
  } catch (_) { ctx.reclaimInFlight = false; return false }
}

const AIRISH = new Set(['air', 'cave_air', 'void_air'])

// A table spot that would block a plan: bedroom cells (idkcraft-4nx: a
// roadside table on B-foot blocked the bed), any wall/door cell of the home
// plan (idkcraft-d7i: a station in the doorway left the house doorless), and
// any castle plan cell of ctx.castle (gfgx: the castle builder runs with
// home=none, so the home check alone let a table land in an unlaid wall
// cell). Unreadable reads as placeable.
function spotBlocked(bot, ctx, x, y, z) {
  try {
    if (require('./placesafe').blocksAccess(bot, x, y, z)) return true // never hem a bed/door/chest in
    const bp = bot.entity?.position
    if (bp && blocksOnlyExit(bot, bp, { x, y, z })) return true
    if (require('./bedfacts').isBedroomCell(ctx && ctx.home, x, y, z)) return true
    const { isPlanCell } = require('./build')
    if (isPlanCell(ctx && ctx.home, x, y, z)) return true
    if (ctx?.farmBuild?.kind === 'farm' && isPlanCell(ctx.farmBuild, x, y, z)) return true
    if (isPlanCell(ctx?.funProject, x, y, z)) return true
    const c = ctx && ctx.castle
    if (c && c.site && typeof c.site.x === 'number' &&
        require('../castle').absPlan(c.site, c.rot | 0, c.blueprintVersion).at.has(`${x},${y},${z}`)) return true
  } catch (_) { /* untestable home: place as before */ }
  return false
}

// Station spot for any placed workstation (table, furnace): solid floor with
// an open cell above within 2 blocks of the body (diagonals too), not a
// plan/bedroom/door cell. In a pit or tunnel nothing is open: dig a solid
// feet-level neighbour (its floor stays) and place there. Null = none.
function stationSpot(bot, ctx, bp, skip = new Set(), accept = null) {
  if (!bp || !bot || typeof bot.blockAt !== 'function') return null
  const bx = Math.floor(bp.x)
  const by = Math.floor(bp.y)
  const bz = Math.floor(bp.z)
  const read = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch (_) { return null } }
  let dig = null
  for (const dy of [0, -1, 1]) {
    for (let r = 1; r <= 2; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue // ring r: nearest first
          const x = bx + dx
          const y = by + dy
          const z = bz + dz
          if (skip.has(`${x},${y},${z}`) || spotBlocked(bot, ctx, x, y, z)) continue
          const below = read(x, y - 1, z)
          if (!below || !below.position || !below.name || AIRISH.has(below.name)) continue
          if (below.boundingBox != null && below.boundingBox !== 'block') continue
          const cell = read(x, y, z)
          if (!cell || !cell.name) continue // unloaded: never place blind
          if (AIRISH.has(cell.name) || PLACE_OVER.has(cell.name)) {
            const at = new Vec3(x, y, z)
            if (!accept || accept(at, below)) return { ref: below, at }
          }
          if (!dig && dy === 0 && r === 1 && Math.abs(dx) + Math.abs(dz) === 1 && typeof bot.dig === 'function' &&
              cell.boundingBox === 'block' && cell.diggable !== false && require('./util').NATURAL_SOLID.has(cell.name)) { // natural terrain only: never a player build
            dig = { ref: below, at: new Vec3(x, y, z), dig: cell }
          }
        }
      }
    }
  }
  return dig
}

module.exports = { repairBenchLeg, stationSpot, FAR_TABLE, PLACE_OVER, itemsOf, dist3, dayOf, tableFar, castleTableSpot, tableFor, tableStation, tableInSight, tableUsable, tableGoal, rememberRoadsideTable, reclaimTable }
