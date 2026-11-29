'use strict'

// Find-or-place a crafting table, moved verbatim out of equip.js
// (idkcraft-oqul.14): craftany.js places its pack table through tableFor,
// and the craftany->equip require edge closed the last craft/craftany/gear
// require cycle. equip.js re-exports tableFor and reads the small helpers
// (itemsOf/dist3/dayOf/tableFar) back from here. Leaf: pathfinder/vec3,
// util, residence, budget, plus deferred bedfacts/build reads (neither
// requires this module back).

const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { issueGoal } = require('./util')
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
    const u = ctx && ctx.equipTableUnreachable
    return !!u && u.day === dayOf(bot) && u.x === t.x && u.y === t.y && u.z === t.z
  } catch (_) { return false }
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

// Placed table for the tool recipes: the walked-to ctx.home.table first
// (craft-step contract), else a table from the inventory placed beside the
// body. Resolves { block, pos }, resolves null while walking into reach,
// and REJECTS when no table can be had (fail loudly, the atl.4 hold keeps
// the menu from re-picking us). Name checks are load-bearing: an air or
// wrong block reads truthy, and activating it waits out the window timeout
// instead of failing (live 26.1 lesson).
function rememberRoadsideTable(ctx, at) {
  ctx.roadsideTable = { x: at.x, y: at.y, z: at.z, used: Date.now() }
}

function tableFor(bot, ctx, { local = false, active = null, allowDig = true } = {}) {
  const nope = (why) => Promise.reject(new Error(why))
  const bp = bot.entity && bot.entity.position
  // Named sites (idkcraft-u07s): the log says which leg failed — pos (no
  // body position), item (no table anywhere to place), ref (a carried
  // table with no viable neighbour cell). The spot verdicts are transient
  // (fail() does not day-latch them); only no-table-item latches.
  if (!bp) return nope('no-table-pos')
  const st = (ctx.equip && typeof ctx.equip === 'object') ? ctx.equip : (ctx.equip = {})
  // Candidate stations: the home table, our own placed one, the menu
  // claim. Ghost entries (mined away) fall through to the inventory branch
  // instead of shadowing it — and a fully-ghosted claim is retracted so the
  // craft step rebuilds again instead of starving us.
  const tables = []
  if (ctx.home && ctx.home.table) tables.push(ctx.home.table)
  if (st.tablePos) tables.push(st.tablePos)
  if (ctx.claimedTable && ctx.claimedTable !== st.tablePos) tables.push(ctx.claimedTable)
  // A standing house-cell table nobody claimed (goal facts.houseTable makes equip feasible on it).
  try { const h = require('./build').houseTableAt(bot, ctx.home); if (h) tables.push(h) } catch (_) { /* no house table */ }
  // Any table already standing nearby (owner 2026-11-18: the map was
  // littered with one table per craft): walk to it before placing ours.
  const seen = seenTable(bot, bp)
  if (seen) tables.push(seen)
  let homeTable = null
  let homeBlock = null
  let farTable = null
  let farBlock = null
  let claimedDead = false
  for (const t of tables) {
    let block = null
    let unreadable = false
    // Vec3-normalised (h9z): claims arrive plain ({x,y,z} from the roadside
    // write below or an older memory file) and prismarine-world calls
    // pos.floored() — a raw read throws, the standing table reads as a
    // ghost, and the next op fails no-table with the item already eaten.
    // Null/throwing reads are unknown (unloaded chunk), never dead: only a
    // verified-different block condemns the roadside claim below.
    try {
      if (bot.blockAt && t && typeof t.x === 'number') {
        block = bot.blockAt(new Vec3(t.x, t.y, t.z))
        if (!block) unreadable = true
      } else unreadable = true
    } catch (_) { block = null; unreadable = true }
    // mlob: a table inside a holed house is no station unless already in
    // reach (build.entranceHoled: the walk would cross the hole); the
    // pack/roadside branch below serves (revmux 02: one in reach still does).
    if (block && block.name === 'crafting_table' && require('./build').entranceHoled(bot, ctx, t) &&
      !require('./craft').tableUsable(bot, block, t)) continue
    if (block && block.name === 'crafting_table') {
      if (local && !require('./craft').tableUsable(bot, block, t)) continue
      // ajoe: a far or today-unreachable station only wins when nothing
      // nearer stands and no table is in the pack to place beside us.
      if (!tableFar(bot, ctx, bp, t)) { homeTable = t; homeBlock = block; break }
      if (!farTable) { farTable = t; farBlock = block }
      continue
    }
    if (!unreadable && t && t === ctx.claimedTable) claimedDead = true
  }
  if (!homeTable && farTable && !itemsOf(bot).some((i) => i && i.name === 'crafting_table')) {
    homeTable = farTable
    homeBlock = farBlock
  }
  if (homeTable) {
    // Reach AND sight (neuc.50 rig): a ditch table in reach but out of
    // sight resolved here and safeCraft threw table-out-of-sight every
    // pick — no pickaxe for 35 min. The walk ends on a seeing cell
    // (craft.tableGoal, the craftany/door shape). Deferred: craft is not a leaf.
    const craftMod = require('./craft')
    if (craftMod.tableUsable(bot, homeBlock, homeTable)) {
      st.walkWaits = 0
      const r = ctx.roadsideTable
      if (r && r.x === homeTable.x && r.y === homeTable.y && r.z === homeTable.z) r.used = Date.now()
      return Promise.resolve({ block: homeBlock, pos: homeTable })
    }
    const key = `equip-table:${homeTable.x},${homeTable.y},${homeTable.z}`
    if (key !== ctx.lastGoalKey && bot.pathfinder && typeof bot.pathfinder.setGoal === 'function') {
      issueGoal(bot, ctx, craftMod.tableGoal(bot, homeTable), key, false)
    }
    st.walkWaits = (st.walkWaits || 0) + 1
    // Walking that never arrives is a stall, not progress: fail so the
    // menu holds us instead of idling here forever.
    if (st.walkWaits > 20) {
      // ajoe: remember the dead walk for the day — the next pick crafts
      // and places its own table instead of re-walking for hours.
      try { ctx.equipTableUnreachable = { day: dayOf(bot), x: homeTable.x, y: homeTable.y, z: homeTable.z } } catch (_) { /* best-effort */ }
      return nope('table-unreachable')
    }
    return Promise.resolve(null) // walking: retry on a later tick
  }
  // No station standing: retract a verified-dead roadside claim so craft
  // rebuilds from planks instead of deadlocking the kit. An unreadable one
  // (null/throwing: unloaded chunk) is kept — retracting it strands the
  // standing table and litters a new one every episode. ctx.home.table is
  // never retracted here: build owns that claim.
  try {
    if (claimedDead) delete ctx.claimedTable
  } catch (_) { /* retract best-effort */ }
  const tableItem = itemsOf(bot).find((i) => i && i.name === 'crafting_table')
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
  const castleSpot = castleTableSpot(bot, ctx, bp, skip)
  if (castleSpot && (!local || dist3(bp, castleSpot.at) <= TABLE_REACH)) {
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
    if (!ledge && below && below.position && AIRISH.has(below.name) &&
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
      if (up && up.name && (AIRISH.has(up.name) || PLACE_OVER.has(up.name))) {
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
    if (spotBlocked(bot, ctx, bx + dx, by, bz + dz)) continue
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
    const sp = stationSpot(bot, ctx, bp, skip)
    if (sp && (allowDig || !sp.dig)) { ref = sp.ref; at = sp.at; digCell = sp.dig || null }
  }
  if (!ref) return nope('no-table-ref')
  // mineflayer places the HELD item: hold the table or a planks block lands
  // (and reads truthy) where the table should be.
  let expired = false
  const canPlace = () => !expired && (!active || active())
  const run = async () => {
    if (!canPlace()) return null
    if (digCell) await bot.dig(digCell)
    if (typeof bot.equip === 'function') {
      try {
        await bot.equip(tableItem, 'hand')
      } catch (_) { /* held already or bust: placement decides */ }
    }
    if (!canPlace()) return null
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

// Nearest standing crafting table within FAR_TABLE, or null.
function seenTable(bot, bp) {
  try {
    const id = bot.registry.blocksByName.crafting_table.id
    const hits = bot.findBlocks({ matching: id, maxDistance: FAR_TABLE, count: 8 })
    let best = null
    for (const p of hits || []) if (!best || dist3(bp, p) < dist3(bp, best)) best = p
    return best ? new Vec3(best.x, best.y, best.z) : null
  } catch (_) { return null }
}

// Pick a roadside table back up once no craft has used it for RECLAIM_IDLE_MS
// (one table rides in the pack instead of one left per craft). A home/castle
// table is never ctx.roadsideTable. True while it owns the tick.
const RECLAIM_IDLE_MS = 10000
function reclaimTable(bot, ctx, now = Date.now()) {
  const r = ctx && ctx.roadsideTable
  if (!r) return false
  try {
    const bp = bot.entity && bot.entity.position
    if (!bp || ctx.reclaimInFlight) return !!ctx.reclaimInFlight
    if (ctx.equipInFlight || ctx.craftInFlight || ctx.craftany) return false
    const hasTable = itemsOf(bot).some((i) => i && i.name === 'crafting_table')
    const pos = new Vec3(r.x, r.y, r.z)
    const d = dist3(bp, { x: r.x + 0.5, y: r.y, z: r.z + 0.5 })
    if (r.dug) {
      // Walk onto the drop; give up after 15 s or once it is in the pack.
      if (hasTable || now - r.dug > 15000) { ctx.roadsideTable = null; return false }
      // One walk issue only: the tick's behaviour owns the goal after that.
      if (d > 1.5 && !r.walked) { r.walked = true; issueGoal(bot, ctx, new goals.GoalNear(r.x, r.y, r.z, 0), `reclaim-table:${r.x},${r.y},${r.z}`, false) }
      return false
    }
    const b = bot.blockAt(pos)
    if (!b || b.name !== 'crafting_table' || d > FAR_TABLE) { ctx.roadsideTable = null; return false }
    if (now - (r.used || 0) < RECLAIM_IDLE_MS || hasTable || d > 4.5 || typeof bot.dig !== 'function') return false
    ctx.reclaimInFlight = true
    try { console.log(`table reclaim at ${r.x},${r.y},${r.z}`) } catch (_) { /* log best-effort */ }
    for (const k of ['claimedTable']) { const c = ctx[k]; if (c && c.x === r.x && c.y === r.y && c.z === r.z) delete ctx[k] }
    const st = ctx.equip
    if (st && st.tablePos && st.tablePos.x === r.x && st.tablePos.y === r.y && st.tablePos.z === r.z) st.tablePos = null
    void Promise.resolve().then(() => bot.dig(b)).then(() => { r.dug = Date.now() }, () => { ctx.roadsideTable = null })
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
function stationSpot(bot, ctx, bp, skip = new Set()) {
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
          if (AIRISH.has(cell.name) || PLACE_OVER.has(cell.name)) return { ref: below, at: new Vec3(x, y, z) }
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

module.exports = { stationSpot, FAR_TABLE, PLACE_OVER, itemsOf, dist3, dayOf, tableFar, castleTableSpot, tableFor, seenTable, rememberRoadsideTable, reclaimTable }
