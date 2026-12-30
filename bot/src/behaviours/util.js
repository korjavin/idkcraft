'use strict'

// Shared behaviour helpers (idkcraft-08i): byte-identical say/clearGoal
// lived in six behaviour files, botPos in three (plus a home.js variant
// without the try). One copy, so a latch fix lands everywhere at once.
// Requires only the external vec3 leaf (real bot.blockAt calls pos.floored,
// so plain {x,y,z} would throw), the pure castle data module (no
// requires of its own) and residence (vec3 + castle) — still no repo import cycles.
const { Vec3 } = require('vec3')
const castle = require('../castle')
const metrics = require('../metrics')
const residence = require('../residence') // isInside; requires only vec3 + castle

// Owner 2026-11-14: the same behaviour line within 10 min is suppressed (log keeps it).
const SAY_SAME_MS = 10 * 60 * 1000
function say(bot, line, now = Date.now()) {
  try {
    const seen = bot._said || (bot._said = new Map())
    const at = seen.get(line)
    if (typeof at === 'number' && now - at < SAY_SAME_MS) { console.log(`chat dup suppressed: ${line}`); return false }
    seen.set(line, now)
    if (seen.size > 200) seen.delete(seen.keys().next().value)
    bot.chat(line)
    return true
  } catch (_) { return false /* chat best-effort, like goal.js */ }
}

// Drop a live pathfinder goal like stopOnce, but without stop(): its latch
// would swallow the next setGoal issued on the same tick (gather pattern).
function clearGoal(bot, ctx) {
  try {
    if (bot.pathfinder && bot.pathfinder.goal && typeof bot.pathfinder.setGoal === 'function') {
      bot.pathfinder.setGoal(null)
    }
  } catch (_) { /* body best-effort */ }
  ctx.lastGoalKey = ''
}

// idkcraft-oqul.8: exact pass-through for the one literal pattern
// `bot.pathfinder.setGoal(goal, dynamic); ctx.lastGoalKey = key` — a throw
// from setGoal still leaves the key unwritten, and dynamic is never
// defaulted (follow/fight pass true). The other lastGoalKey paths (clear,
// idle-stop, invalidate-to-reissue, try-wrapped issue) stay hand-written:
// see the lastGoalKey note in test/ctx-fields.json.
function issueGoal(bot, ctx, goal, key, dynamic) {
  bot.pathfinder.setGoal(goal, dynamic)
  ctx.lastGoalKey = key
}

function botPos(bot) {
  try {
    const p = bot && bot.entity && bot.entity.position
    if (p && typeof p.x === 'number') return p
  } catch (_) { /* no position */ }
  return null
}

// Residence floors (residence.js interior): for hut/house the floored
// home.interior box — raw float compares put the back row and east column
// outside (live jr2.3: a bedroom order at z=4.5 read as outside and walked
// A* at the shut door). Moved from home.js (idkcraft-oqul.11) so the
// reflexes read it without loading home; home.js re-exports it.
function isInside(bot, home) {
  try {
    const bp = botPos(bot)
    if (!bp || !home) return false
    return residence.of(home).interior(home, bp)
  } catch (_) {
    return false
  }
}

// "x y z" for the honest can't-see-you lines (bring, deliver); moved from
// bring.js (idkcraft-oqul.11).
function atPos(bot) {
  const bp = bot.entity && bot.entity.position
  return bp ? `${Math.round(bp.x)} ${Math.round(bp.y)} ${Math.round(bp.z)}` : 'unknown'
}

module.exports = { say, clearGoal, issueGoal, botPos, isInside, atPos }

// Owner-build protection (idkcraft-drq): the single break guard every
// direct dig site calls. Breakable = natural terrain or blocks the bot
// placed itself this session (ctx.placedByBot, populated by trackPlaced).
// Everything else is protected, including owner-plausible naturals
// (cobblestone, ice, obsidian) and bare/stripped logs. Default deny:
// unknown names, nulls and errors all refuse. Quiet by design — callers
// log the protected: line when a denial changes a decision, so scans
// that evaluate dozens of cells do not flood the log.
const NATURAL_SOLID = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'mud', 'muddy_mangrove_roots',
  'sand', 'red_sand', 'gravel', 'clay', 'soul_sand', 'soul_soil',
  'stone', 'granite', 'diorite', 'andesite', 'deepslate', 'tuff', 'calcite',
  'dripstone_block', 'sandstone', 'red_sandstone', 'infested_stone',
  'snow', 'snow_block', 'ice', 'packed_ice', 'ancient_debris',
  'netherrack', 'basalt', 'blackstone', 'soul_sand', 'soul_soil',
  'magma_block', 'end_stone',
  'nether_wart_block', 'warped_wart_block',
])
// NOTE: matches flat.js DIG_ALLOWLIST (ice, nether/end terrain) except
// blue_ice, which is crafted-only and always a build. flat.js keeps its own
// allowlist + structureNear proximity gate; canBreak is the cross-behaviour
// floor both defer to at the dig moment.

// Clearable flora (moved from stockpile.js so the guard shares it): grows
// back, never part of a build. Torches are NOT here — foreign torches stay
// protected (build.js REPLACEABLE is wider on purpose: it only clears its
// own blueprint cells).
const CLEAR_FLORA = new Set([
  'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'bush',
  'snow', 'poppy', 'dandelion', 'oxeye_daisy', 'cornflower', 'azure_bluet',
  'allium', 'blue_orchid', 'lily_of_the_valley', 'red_tulip', 'orange_tulip',
  'white_tulip', 'pink_tulip', 'vine', 'glow_lichen',
  // g0z.22: same 1.21.5+ ground flora as build REPLACEABLE (without it the
  // dig guard refuses what the castle executor clears, and the cell blocks
  // as 'protected' instead of 'kept').
  'leaf_litter', 'wildflowers', 'firefly_bush',
  'short_dry_grass', 'tall_dry_grass', 'pink_petals',
  'brown_mushroom', 'red_mushroom', // h0lo.32: stew ingredients

  'sunflower', 'lilac', 'rose_bush', 'peony',
  'golden_dandelion', 'cactus_flower',
])

function isWoody(name) {
  return typeof name === 'string' && /(_log|_stem|_hyphae|_wood)$/.test(name)
}

// Seed tufts + mature wheat the farm step (idkcraft-1z1m) may break:
// regrowable flora and crops, never part of a build. Step-scoped
// (ctx.step === 'farm') so no other executor inherits it; wheat maturity
// is fail-closed on unreadable age, so young crops are never griefed on a
// body whose blocks carry no properties.
const FARM_TUFT = new Set(['short_grass', 'grass', 'tall_grass', 'fern', 'large_fern'])
function farmDiggable(block, props) {
  try {
    if (!block || typeof block.name !== 'string') return false
    if (FARM_TUFT.has(block.name)) return true
    if (block.name === 'pumpkin' || block.name === 'melon') return true // the fruit; the stem regrows it
    const ripe = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3 }[block.name]
    if (ripe == null) return false
    const p = props || (typeof block.getProperties === 'function' ? block.getProperties() : null)
    return !!p && Number(p.age) === ripe
  } catch (_) { return false }
}

function cellName(bot, x, y, z) {
  try {
    const b = bot && typeof bot.blockAt === 'function' ? bot.blockAt(new Vec3(x, y, z)) : null
    return (b && typeof b.name === 'string') ? b.name : null
  } catch (_) { return null }
}

function crownNear(bot, x, y, z) {
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue
        const n = cellName(bot, x + dx, y + dy, z + dz)
        if (!n) continue
        if (n.endsWith('_leaves') || n === 'nether_wart_block' || n === 'warped_wart_block') return true
      }
    }
  }
  return false
}

// A log/stem is a tree only with a woody column above or below AND a leaf
// crown (or nether wart) around the column TOP: walk the woody cells up
// from the target (bounded) and look for leaves there. Judging at the
// target instead accepts cabin pillars under a canopy (leaves beside the
// middle of the pillar) and refuses the low logs of tall trunks (no
// leaves within 2 of the bottom). A solid cap directly above the top
// (planks, slabs: a roof, not sky) vetoes. Fails closed without a world
// view. Residual: a placed pillar deliberately crowned with leaves reads
// as a tree — indistinguishable, accepted.
function isTreeLog(bot, block) {
  try {
    if (!bot || typeof bot.blockAt !== 'function' || !block || !block.position) return false
    const p = block.position
    if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return false
    const x = Math.floor(p.x)
    const y = Math.floor(p.y)
    const z = Math.floor(p.z)
    const above = cellName(bot, x, y + 1, z)
    const below = cellName(bot, x, y - 1, z)
    if (!isWoody(above) && !isWoody(below)) {
      // Trunk remnant: the lower logs are already chopped (air below) and
      // the crown sits directly above. Without this the last log of every
      // trunk reads 'protected'. Below MUST be air: a lone log on dirt or
      // planks with leaves above is decor, not a remnant.
      const airBelow = below === 'air' || below === 'cave_air' || below === 'void_air'
      if (airBelow && above && (above.endsWith('_leaves') || above === 'nether_wart_block' || above === 'warped_wart_block') &&
          crownNear(bot, x, y, z)) return true
      return false
    }
    let top = y
    for (let i = 1; i <= 32; i++) {
      if (!isWoody(cellName(bot, x, y + i, z))) break
      top = y + i
    }
    const cap = cellName(bot, x, top + 1, z)
    if (cap && isWall(cap) && !cap.endsWith('_leaves') &&
        cap !== 'nether_wart_block' && cap !== 'warped_wart_block') return false
    return crownNear(bot, x, top, z)
  } catch (_) { return false }
}

// Walk-through blocks for the wall check below: real mineflayer reports
// these via boundingBox 'empty', fakes carry the name only.
const NOT_WALL = new Set(['water', 'lava', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])

function isWall(name) {
  return typeof name === 'string' && name !== 'air' && name !== 'cave_air' &&
    name !== 'void_air' && !CLEAR_FLORA.has(name) && !NOT_WALL.has(name)
}

// Solid horizontal neighbours at the feet plane (0-4). Only proven walls
// count: unknown cells never do. (Asymmetry is deliberate: protection
// fails closed because a destroyed build is unrecoverable, while the trap
// rule needs proof because over-denying bricks legitimate digging such as
// flat restock on open ground.)
function walledSides(bot, feet) {
  try {
    if (!bot || typeof bot.blockAt !== 'function') return 0
    const fx = Math.floor(feet.x)
    const fy = Math.floor(feet.y)
    const fz = Math.floor(feet.z)
    const offs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
    let n = 0
    for (const [dx, dz] of offs) {
      let b = null
      try { b = bot.blockAt(new Vec3(fx + dx, fy, fz + dz)) } catch (_) { b = null }
      if (!b) continue
      if (b.boundingBox === 'empty') continue
      if (isWall(b.name)) n++
    }
    return n
  } catch (_) { return 0 }
}

// A below-feet dig is a trap only in a real depression: one wall (a trunk,
// a bump, the rim of the hole flat is filling) still leaves a 1-deep dig
// jumpable, and so does a corner; three walls mean the deepened cell has
// no same-level way out.
const TRAP_WALLS = 3

// Blocks that fall when their support is dug (sand, gravel, concrete
// powder): digging one of these directly is safe (it breaks into item
// form), but digging its SUPPORT drops the stack onto whatever is below.
function isGravityBlock(name) {
  return name === 'sand' || name === 'red_sand' || name === 'gravel' ||
    (typeof name === 'string' && name.endsWith('_concrete_powder'))
}

// Name of the gravity block directly above pos, or null. Unknown cells
// return null: trap rules need proof (see walledSides above).
function gravityAbove(bot, pos) {
  try {
    if (!bot || typeof bot.blockAt !== 'function' || !pos) return null
    const b = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) + 1, Math.floor(pos.z)))
    const n = b && b.name
    return isGravityBlock(n) ? n : null
  } catch (_) { return null }
}

// atl.20: is the cell directly below pos a PROVEN solid landing (a known
// solid block — air, water/lava and unknown cells are not)? The landing
// is never dug, only stood on, so protection does not apply to it. Used
// by bring's below-feet exemption: digging the ore under your feet onto
// solid stone is what a player does (a safe 1-block drop), not a trap.
// The guard itself stays conservative for every other behaviour (equip's
// no-deepen rule, forage/flat skips), which never loop on this denial.
function solidBelow(bot, pos) {
  try {
    if (!bot || typeof bot.blockAt !== 'function' || !pos) return false
    const b = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z)))
    if (!b) return false
    if (b.boundingBox === 'empty') return false
    return isWall(b.name)
  } catch (_) { return false }
}

// denyReason is the guard's single decision point. Returns null when the
// dig is allowed, else a self-trap reason ('below-feet': the target is
// below the feet plane while the bot already stands in a depression, so
// the dig would deepen the hole; 'gravity': the dig would drop a sand /
// gravel stack onto the bot's own head — owner session 2026-09-28:
// recover dig_up opened a sand ceiling at -11 56 124 and the bot
// suffocated 2s after the dig finished; 'submerged': water in the target
// cell or above it, the dig needs a dive — prod 2026-09-28 drowned on
// one) or 'protected' (owner-build protection). A below-feet dig on open
// ground stays allowed: it makes a 1-deep hole the bot jumps out of.
// Both trap rules need a known position and proven cells; without either
// they cannot prove a trap and stay out, while the protection rules below
// them still fail closed.
// Water-like cells for the breath guard (idkcraft-0u9): plain water plus
// the flora that only stands in water (mirrors swim.js WET_NAMES).
const WET_DIG_NAMES = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])

function isWetDigName(name) {
  return typeof name === 'string' && WET_DIG_NAMES.has(name)
}

// Water in the cell or directly above it — the shared 'submerged'
// predicate (bring.js costs wet candidates without digging them).
function submergedAt(bot, x, y, z) {
  try {
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return false
    return isWetDigName(cellName(bot, Math.floor(x), Math.floor(y), Math.floor(z))) ||
      isWetDigName(cellName(bot, Math.floor(x), Math.floor(y) + 1, Math.floor(z)))
  } catch (_) { return false }
}

function denyReason(bot, block, ctx, permittedYardCell) {
  try {
    if (!block || typeof block.name !== 'string') return 'protected'
    const name = block.name
    if (name === 'air' || name === 'cave_air' || name === 'void_air') return null
    // Breath (idkcraft-0u9): a dig the bot must submerge its head for —
    // water in the target cell or directly above it. Prod 2026-09-28
    // drowned mid-dig on an underwater vein; the ticker breath reflex
    // rescues the body, this refusal keeps digs out of the water in the
    // first place. A property of the target, not the stance, so it sits
    // above the trap rules; unknown cells read dry (proof rule, above).
    const pos = block.position
    if (pos && submergedAt(bot, pos.x, pos.y, pos.z)) return 'submerged'
    if ((ctx?.flat?.phase === 'dig' || ((!ctx?.flat || ctx.flat.parked) && ['castlefetch', 'gather', 'equip', 'forage'].includes(ctx?.step))) &&
        require('../flat-surfaces').protectedFloor(bot, ctx, pos)) return 'protected'
    const feet = botPos(bot)
    if (feet && pos && typeof pos.y === 'number' && Math.floor(pos.y) < Math.floor(feet.y)) {
      const near = Math.abs(Math.floor(pos.x) - Math.floor(feet.x)) <= 1 &&
        Math.abs(Math.floor(pos.z) - Math.floor(feet.z)) <= 1
      if (near && walledSides(bot, feet) >= TRAP_WALLS) return 'below-feet'
    }
    // Never dig a support out from under a gravity block in the bot's own
    // column: the stack falls onto the bot. The exemption is only the body
    // cells (feet, head): digging the sand out of the cell you already
    // occupy is the escape when buried. A gravity block HIGHER up with
    // more gravity above it is itself a support — digging it drops the
    // stack through your air cells onto your head. Below-feet targets stay
    // with the rule above (a gravity block directly above the floor is the
    // feet cell itself, i.e. already buried).
    if (feet && pos && typeof pos.y === 'number' && Math.floor(pos.y) >= Math.floor(feet.y)) {
      const ty = Math.floor(pos.y)
      if (Math.floor(feet.x) === Math.floor(pos.x) && Math.floor(feet.z) === Math.floor(pos.z) &&
          gravityAbove(bot, pos) && !(isGravityBlock(name) && ty <= Math.floor(feet.y) + 1)) {
        return 'gravity'
      }
    }
    return protectedReason(bot, block, ctx, permittedYardCell)
  } catch (_) { return 'protected' }
}

// Interior box + 1 ring (walls) (all the way down) to the roof, plus
// the apron (yard ground around it, below the doorstep level). Home shape: site, interior{min,max}, v (door dx 3 on v2, else 1).
function inHouseFootprint(home, pos) {
  try {
    const s = home && home.site
    const b = home && home.interior
    if (!s || !b || !b.min || !b.max || !pos) return false
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    if (x >= b.min.x - 1 && x <= b.max.x + 1 && z >= b.min.z - 1 && z <= b.max.z + 1 && y <= b.max.y + 1) return true
    // Apron (idkcraft-0mlh): 2 cells of yard ground past the walls (3 on
    // the door side: outsidePos and two cells in front of it), up to the
    // doorstep level. Prod 2026-10-02: equip dug a 2-4 deep pit on the porch,
    // gohome then arrived at y=69 and died at the door.
    const apron = x >= b.min.x - 3 && x <= b.max.x + 3 && z >= Math.min(b.min.z - 3, s.z - 3) && z <= b.max.z + 3 && y <= s.y + 1
    return apron ? 'apron' : false
  } catch (_) { return false }
}

// Pit escape (idkcraft-0mlh revmux 01 core-1): a recovering body standing
// below the doorstep level (in an old porch pit) may still dig apron cells
// beside it at body height and above — recover's stair/headroom digs —
// never below. Recover only (ctx.recovery): equip in the pit must not
// widen it (revmux 02).
// Castle ground escape (2026-11-11 prod: V2d trapped at y51 under its own
// castle, every dig_up refused as castle ground): like apronEscape, a
// recovering body below site.y may dig natural ground cells beside it at
// body height and above, never plan cells (castle.protects still guards
// them) and never under a falling block (sand/gravel above would drop).
const FALLING = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel|.*_concrete_powder|anvil|chipped_anvil|damaged_anvil)$/
function castleGroundEscape(bot, state, pos) {
  try {
    const feet = botPos(bot)
    if (!feet || !pos || !state || !state.site || !castle.groundCell(state, pos)) return false
    const fy = Math.floor(feet.y)
    if (!(fy < state.site.y && Math.floor(pos.y) >= fy &&
      Math.abs(Math.floor(pos.x) - Math.floor(feet.x)) <= 1 && Math.abs(Math.floor(pos.z) - Math.floor(feet.z)) <= 1)) return false
    const up = bot.blockAt && bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) + 1, Math.floor(pos.z)))
    return !(up && FALLING.test(up.name))
  } catch (_) { return false }
}

function apronEscape(bot, home, pos) {
  const feet = botPos(bot)
  if (!feet || !pos) return false
  const fy = Math.floor(feet.y)
  return fy < home.site.y && Math.floor(pos.y) >= fy &&
    Math.abs(Math.floor(pos.x) - Math.floor(feet.x)) <= 1 && Math.abs(Math.floor(pos.z) - Math.floor(feet.z)) <= 1
}

// The type-rules tail of denyReason, split out so bring's atl.20 exemption
// can unmask what the trap rules hide: denyReason returns 'below-feet'
// before it checks protection (pinned: trap fires before type rules), so
// a 'below-feet' denial over solid may sit on a build. Returns null when
// the block itself is diggable, else 'protected'. Never returns trap
// reasons (revmux 01 core-1).
// Castle guard (shared with behaviours/castle.js guardCastle): a laid plan
// block, or natural ground under the site (idkcraft-g0z.14). Solid ground
// only, like the house footprint: snow layers stay build's clears.
function castleProtects(state, pos, name, props) {
  return castle.protects(state, pos, name, props) ||
    (name !== 'snow' && NATURAL_SOLID.has(name) && castle.groundCell(state, pos))
}

// Castle yard dig ban (idkcraft-g0z.44): natural ground at/above site.y
// inside the footprint that no plan cell covers — the yard the owner
// walks. Plan cells (a wrong wall occupant, moat 'dig' cells, keep-clear
// 'air') stay diggable, below site.y is groundCell already, and flora /
// leaves / logs / ores are not NATURAL_SOLID. Shared by protectedReason
// and guardCastle's break fn.
function yardDigBan(state, pos, name) {
  try {
    const site = state && state.site
    if (!site || typeof site.x !== 'number' || !pos || typeof pos.y !== 'number') return false
    if (name === 'snow' || !NATURAL_SOLID.has(name)) return false
    if (Math.floor(pos.y) < site.y) return false
    if (!castle.inFootprint(state, pos)) return false
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
    return !castle.absPlan(site, state.rot, state.blueprintVersion).at.has(k)
  } catch (_) { return false }
}

const KEEP_OWN = /(chest|furnace|_door)$/

// Castle footprint is ours (idkcraft-vmzq.40): for the castle step only
// (ctx.castleClear, set by castle.js digCell), a blocker in the footprint
// is cleared like terrain — planks, a building log, fences, foreign blocks
// — instead of a permanent hole. Never beds, doors or containers (their
// contents): RELOCATE ones the castle empties first (ctx.castleClear
// 'emptied'), the rest stay holes. ponytail: furnaces stay holes — a
// deposit by free slot cannot restore their fuel/output slots. Laid castle blocks stay protected
// (castleProtects runs first); outside the footprint default-deny stands.
const CASTLE_KEEP = /(_bed|_door|chest|barrel|furnace|smoker|shulker_box|hopper|dropper|dispenser|crafter|lectern|chiseled_bookshelf|bookshelf|enchanting_table|decorated_pot|jukebox|brewing_stand|campfire|vault|spawner)$/ // g0z.49: the attic nook (a foreign-clear never digs shelves or the table)
const RELOCATE = /^(chest|trapped_chest|barrel)$/
function castleClears(ctx, pos, name) {
  // 'clearance' (qxql.127.15): one required fleet prep cell, chosen and stowed by castle.js.
  if (typeof name === 'string' && ctx && ctx.castleClear === 'clearance') return true
  if (typeof name !== 'string' || !ctx || !ctx.castleClear || !ctx.castle || !castle.inFootprint(ctx.castle, pos)) return false
  return !CASTLE_KEEP.test(name) || (ctx.castleClear === 'emptied' && RELOCATE.test(name))
}

// Our own placement this session (idkcraft-dahd): the positional key plus
// the laid-name check (a swap while the chunk was unloaded fires no
// blockUpdate, so a mismatched name is someone else's block). No recorded
// name = trust the key. Shared by the dig guard and equip's scaffold scan.
function isOwnPlaced(ctx, block) {
  try {
    const pos = block && block.position
    const name = block && block.name
    const pkey = pos && `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
    const laid = pkey && ctx && ctx.placedNames instanceof Map ? ctx.placedNames.get(pkey) : undefined
    return !!(pkey && ctx && ctx.placedByBot instanceof Set && ctx.placedByBot.has(pkey) &&
      (laid === undefined || laid === name))
  } catch (_) { return false }
}

// A composter is usable while we can still identify the continuously loaded
// station we placed. A same-name block in a reloaded column proves nothing.
const storagePlacements = new WeakMap()

function isOwnComposter(bot, ctx, block) {
  return block?.name === 'composter' && isOwnStoragePlacement(bot, ctx, block)
}

function isOwnStoragePlacement(bot, ctx, block) {
  const at = block?.position
  if (!at || !isOwnPlaced(ctx, block)) return false
  const proof = storagePlacements.get(ctx)?.get(`${at.x},${at.y},${at.z}`)
  const column = proof?.column.deref()
  return !!column && block.name === proof.name && bot.game?.dimension === proof.dimension && column === bot.world?.getColumnAt?.(at)
}

function protectedReason(bot, block, ctx, permittedYardCell) {
  try {
    if (!block || typeof block.name !== 'string') return 'protected'
    const name = block.name
    const pos = block.position
    // Beds are never dug, even our own (idkcraft-jrp): placedByBot is
    // positional, so a stale entry (a roadside table on B-foot, hand-cleared,
    // then the bed placed into the same cell) would license a recover dig to
    // pop the bedroom. No behaviour digs beds (bring-bed crafts fresh, the
    // bed step fails loud on halves).
    if (name.endsWith('_bed') && !(ctx && ctx.castleClear === 'clearance')) return 'protected'
    // Castle blocks (idkcraft-g0z.2): guarded for every executor BEFORE the
    // placedByBot exemption — the bot laid them, and that must not license
    // a recover/gather dig through the castle wall. Stairs (g0z.47) pass
    // the block state, so a mis-faced stair falls through to the castle
    // step's own footprint clear below (narrowly: only castleClear digs it;
    // every other executor still hits default-deny).
    let props = null
    try { props = block && typeof block.getProperties === 'function' ? block.getProperties() : null } catch (_) { props = null }
    // The v2 door sill swap (lqgo: castle.js digCell) digs its own natural
    // ground cell; everything else keeps the castle guard.
    const sill = !!(ctx && ctx.castleSill) && NATURAL_SOLID.has(name)
    const groundEscape = !!(ctx && ctx.recovery && ctx.castle) && !castle.protects(ctx.castle, pos, name, props) && castleGroundEscape(bot, ctx.castle, pos) // recover only
    // Enclosed (src/enclosed.js): while the escape is live, recover digs may open laid own castle cells too.
    const enclosedOwn = !!(ctx && ctx.recovery && ctx.castle && ctx.enclosedUntil > Date.now()) && !CASTLE_KEEP.test(name) && castle.protects(ctx.castle, pos, name, props)
    // A temporary animal step can change one unplanned ground cell.
    const exit = ctx?.castleAnimalExit
    const step = exit && exit.x === pos.x && exit.y === pos.y && exit.z === pos.z &&
      pos.y === ctx.castle.site.y - 1 && castle.groundCell(ctx.castle, pos)
    if (ctx && ctx.castle && !step && !sill && !groundEscape && !enclosedOwn && castleProtects(ctx.castle, pos, name, props)) return 'protected'
    if (ctx && ctx.castleShelf && (castleProtects(ctx.castleShelf, pos, name, props) || yardDigBan(ctx.castleShelf, pos, name))) return 'protected' // h0lo.74: the shelved castle keeps its guards
    if (castle.anyCastle(ctx, (c, own) => !own && castle.protects(c, pos, name, props))) return 'protected' // a peer's laid castle cell
    if (castleClears(ctx, pos, name)) return null // vmzq.40: castle step, footprint blocker
    // Castle yard (idkcraft-g0z.44): after the castle step's own clears
    // (prep cuts, litter, foreign-clear keep working), before the own
    // exemption — own scaffold in the yard is the sweep's, not recover's.
    const approvedHere = permittedYardCell && permittedYardCell.x === pos.x && permittedYardCell.y === pos.y && permittedYardCell.z === pos.z
    if (!approvedHere && yardDigBan(ctx && ctx.castle, pos, name)) return 'protected'
    // House footprint (idkcraft-e5ba): natural ground under/around our own
    // house is its floor and door support, never scaffold. Solid ground only:
    // build's own clears (flora, snow) stay legal.
    // The whole column below the roof is covered (equip would otherwise dig
    // under the floor). Bot-placed patches above the floor layer stay diggable.
    if (ctx && ctx.farmBuild && require('../farm-plan').protects(ctx.farmBuild, pos, name)) return 'protected' // qphv.2: laid farm cells, own or not
    const own = isOwnPlaced(ctx, block)
    let fp = name !== 'snow' && NATURAL_SOLID.has(name) && inHouseFootprint(ctx && ctx.home, pos)
    if (fp === 'apron' && ctx.recovery && apronEscape(bot, ctx.home, pos)) fp = false // recover only (revmux 02 core-1)
    if (fp && !(pos.y >= ctx.home.site.y && own)) return 'protected'
    // Own placements (idkcraft-dahd, live in prod since trackPlaced defers to
    // spawn): only scaffold and litter. Containers and doors stay ours for
    // keeps anywhere; inside the house footprint (box + apron) only scaffold
    // material (natural above the floor, or cobblestone) is exempt — the walls, door, table, chest, furnace
    // and torches of the home keep the type rules (prod behaviour before).
    // Cobblestone is the scaffold item (equip scaffoldCount), not terrain;
    // below the floor level it is ground support like the e5ba rule.
    if (step && name === 'cobblestone') return null
    if (own && !KEEP_OWN.test(name) && (fp || !inHouseFootprint(ctx.home, pos) ||
      (name === 'cobblestone' && pos.y >= ctx.home.site.y))) return null
    if (CLEAR_FLORA.has(name) || NATURAL_SOLID.has(name)) return null
    // Farm digs (idkcraft-1z1m): the farm step only (ctx.step === 'farm')
    // may break seed tufts and MATURE wheat — regrowable, never part of a
    // build. Sits after the footprint/castle rules above, so walled fields
    // keep their protection.
    // h0lo.59: foodRecovery too (else a crop seen from farmbuild lifts the food cooldown, then the dig is refused)
    if (ctx && (ctx.step === 'farm' || ctx.step === 'farmbuild' || ctx.step === 'foodRecovery') && farmDiggable(block, props)) return null // farmbuild: the built field's crop cycle
    if (name.endsWith('_ore') || name.endsWith('_leaves')) return null
    const woody = (name.endsWith('_log') && !name.startsWith('stripped_')) ||
      name.endsWith('_stem') || name.endsWith('_hyphae')
    if (woody) return isTreeLog(bot, block) ? null : 'protected'
    return 'protected'
  } catch (_) { return 'protected' }
}

// Structure dig guard (shared, every bot.dig caller): a laid cell of the own
// castle, any peer castle or the own farm is never broken. A build step
// repairing a WRONG cell is unaffected: protects() matches only the right
// block (and stair facing). Same escapes as protectedReason: the v2 door
// sill swap and the live enclosed escape.
function structureOwner(ctx, pos, name, props) {
  try {
    if (!ctx || !pos || typeof name !== 'string') return null
    const c = castle.anyCastle(ctx, (st) => castle.protects(st, pos, name, props))
    if (c) {
      if (c === ctx.castle && (ctx.castleSill || ((ctx.recovery || ctx.galleryCut === pos) && ctx.enclosedUntil > Date.now()))) return null
      return c === ctx.castle ? 'castle' : 'peer-castle'
    }
    if (ctx.farmBuild && require('../farm-plan').protects(ctx.farmBuild, pos, name)) return 'farm'
  } catch (_) { /* unreadable: no veto */ }
  return null
}

// Caller file of a dig, for the protect line (first frame outside util.js).
function digCaller() {
  const m = /behaviours\/(?!util\.js)([\w-]+)\.js|src\/(?!behaviours\/)([\w-]+)\.js/.exec(String(new Error().stack).split('\n').slice(2).join('\n'))
  return m ? m[1] || m[2] : '?'
}

function installDigGuard(bot, ctx) {
  if (!bot || bot._digGuardInstalled) return
  if (typeof bot.dig !== 'function') {
    if (typeof bot.once === 'function') bot.once('spawn', () => installDigGuard(bot, ctx))
    return
  }
  bot._digGuardInstalled = true
  const orig = bot.dig.bind(bot)
  bot.dig = (block, ...rest) => {
    const pos = block && block.position
    let props = null
    try { props = block && typeof block.getProperties === 'function' ? block.getProperties() : null } catch (_) { props = null }
    let owner = structureOwner(ctx, pos, block && block.name, props)
    // A verified replacement may release just this floor torch. The
    // normal fleet access reservation below still applies.
    if (owner === 'castle' && ctx.step === 'carpet' && block.name === 'torch' &&
        typeof rest[2] === 'function' && rest[2]() && require('../wall-light').wallLight(bot, pos)) owner = null
    if (owner === 'farm' && ctx.step === 'farmbuild' && rest[4]?.rotatePastureGate &&
        require('../farm-plan').sidewaysGate(ctx.farmBuild, block)) owner = null
    // Fleet access steps remain protected even when a different work step
    // calls dig directly. Only the recorded owner's guarded cleanup may dig.
    if (!owner && ctx?.castle?.fleetId && pos && castle.inFootprint(ctx.castle, pos)) {
      const access = require('../fleet-access-record')
      const state = access.snapshot(bot, ctx.castle)
      // h0lo.28: the castle step may clear a finished job's conflict cell (prep, h0lo.25);
      // guarding it refused every prep dig in prod. Other steps keep it protected.
      if (state.error || (ctx.step === 'castle' ? state.active : state.reserved).has([pos.x, pos.y, pos.z].join(','))) {
        const guard = rest[3]
        const job = state.jobs.find(j => j.id === guard?.accessOwner)
        if (job?.mode !== 'clean' || job.owner !== bot.username || !guard || guard.accessOwner !== job.id ||
            guard.dimension !== job.dimension || typeof guard.consume !== 'function' ||
            !access.geometry(job).steps.some(s => s.stage === 'owned' && s.state === guard.expectedStateId && access.same(s.pos, pos))) owner = 'fleet-access'
      }
    }
    if (owner) {
      console.log(`protect skip ${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)} ${block.name} owner=${owner} by=${(ctx && ctx.step) || '-'}/${digCaller()}`)
      return Promise.reject(new Error('protected'))
    }
    return orig(block, ...rest)
  }
}

// Mine targets that only exist as builds (castle cobble walls, farm
// farmland, planks, bricks...): Baritone's #mine suspends the break ban for
// its targets and picks the nearest, so asking for one mines our own walls.
// shortcut: a name list, not a position box (Baritone takes names only); a mod-side no-break box if a natural name needs it.
const BUILT_ONLY = /^(cobblestone|mossy_cobblestone|farmland|dirt_path|glass|hay_block|bookshelf|chest|crafting_table|furnace)$|^(polished_|cobbled_|cracked_|chiseled_|stripped_|smooth_)|_(planks|bricks|tiles|fence|fence_gate|door|trapdoor|stairs|slab|wall|wool|glass|pane|carpet|bed|torch)$/

function canBreak(bot, block, ctx) {
  return denyReason(bot, block, ctx) === null
}

// Blocks whose right-click USES instead of placing (idkcraft-vmzq.27): a
// placement click on one opens its GUI (or toggles/uses it) instead of
// landing the block — and the stuck-open window desyncs every later
// equip/place (mineflayer clicks land in the open window, not the
// inventory), so the server refuses all placements from then on. Prod
// shape: the castle stalled at 70 with every placement refused after a
// seed chest was clicked. findRef (build, flat) and beds' fillRef never
// return one. Fail-safe direction: when in doubt a name belongs here — a
// skipped ref retries as a hole, a clicked GUI stalls the bot.
const INTERACT_REF = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'barrel',
  'furnace', 'blast_furnace', 'smoker',
  'hopper', 'dropper', 'dispenser', 'crafter', 'crafting_table',
  'enchanting_table', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'grindstone', 'loom', 'stonecutter', 'cartography_table',
  'smithing_table', 'brewing_stand', 'lectern', 'jukebox',
  'note_block', 'lever', 'bell', 'daylight_detector',
  'comparator', 'repeater', 'cake',
  'command_block', 'chain_command_block', 'repeating_command_block',
  'structure_block', 'jigsaw', 'dragon_egg', 'respawn_anchor',
  'chiseled_bookshelf', 'vault', 'campfire', 'shulker_box', 'cauldron',
])
const INTERACT_SUFFIX = ['_door', '_button', '_fence_gate', '_trapdoor', '_bed', '_sign', '_shulker_box', '_cauldron', '_campfire']
function isInteractRef(name) {
  if (typeof name !== 'string') return false
  if (INTERACT_REF.has(name)) return true
  return INTERACT_SUFFIX.some((s) => name.endsWith(s))
}

function logDeny(block, reason) {
  try {
    const n = (block && block.name) || '?'
    const p = block && block.position
    const at = (p && typeof p.x === 'number')
      ? `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`
      : '? ? ?'
    if (reason === 'below-feet' || reason === 'gravity' || reason === 'submerged') {
      console.log(`selftrap: refused dig ${n} at ${at} (${reason})`)
    } else {
      console.log(`protected: ${n} at ${at}`)
    }
  } catch (_) { /* logging never breaks a dig */ }
}

// Jump-place timing (idkcraft-6x7.11): the server refuses a block that would
// overlap the placer's own hitbox, and the pathfinder's 1x1 tower fires as
// soon as the feet clear the REFERENCE top (y+0.42) while the new block still
// spans y..y+1 — refused, reset=place_error, re-jump, same race (S6-LEAD:
// 300+ refusals, reached only when one packet happened to land at the apex).
// Hold a rising placement until the feet clear the destination; the
// continuation runs after the tick's position packet is sent. Bounded: a jump
// that peaks below it (or a body not rising) places as before.
const FEET_CLEAR_TICKS = 8
async function feetClear(bot, ref, face) {
  const rp = ref && ref.position
  if (!rp || !face || typeof bot.waitForTicks !== 'function') return
  const dy = rp.y + face.y
  const dx = rp.x + face.x + 0.5
  const dz = rp.z + face.z + 0.5
  for (let i = 0; i < FEET_CLEAR_TICKS; i++) {
    const e = bot.entity
    const p = e && e.position
    if (!p || !(e.velocity && e.velocity.y > 0)) return
    if (p.y + 1.8 <= dy) return
    if (Math.abs(p.x - dx) >= 0.8 || Math.abs(p.z - dz) >= 0.8) return // half-width 0.3 + 0.5
    if (p.y >= dy + 1) {
      // Measured on the rig: a packet sent on the first tick above (y+1.0013)
      // is still refused, one tick later (y+1.17) lands — the server judges
      // the previous position. Only a held placement pays this extra tick.
      if (i > 0) await bot.waitForTicks(1)
      return
    }
    await bot.waitForTicks(1)
  }
}

// Wraps bot.placeBlock with feetClear. createTicker runs before mineflayer
// injects its plugins (inject_allowed is a setTimeout 0), so a missing
// placeBlock defers the install to the first spawn.
function installPlaceTiming(bot) {
  if (!bot || bot._placeTimingInstalled) return
  if (typeof bot.placeBlock !== 'function') {
    if (typeof bot.once === 'function') bot.once('spawn', () => installPlaceTiming(bot))
    return
  }
  bot._placeTimingInstalled = true
  const orig = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, opts) => {
    // The hand at issue time (vmzq.47): eat/fight equip on the 1 Hz ticks
    // and race the feet-clear wait below — _genericPlace sends CURRENT
    // heldItem, so a swapped hand sends the wrong item and the server
    // refuses 'still air'. Snapshot now, re-assert after the wait.
    const want = bot.heldItem || null
    await feetClear(bot, ref, face)
    assertRefSolid(bot, ref)
    await reassertHand(bot, want)
    return orig(ref, face, opts)
  }
}

// The reference may have gone while the feet cleared (a dig resolving
// under us, a client/server ghost): placing against air is a doomed
// packet, so fail fast with the reason instead. Only air-like refuses —
// an unreadable chunk reads as placed-against, never as gone.
function assertRefSolid(bot, ref) {
  const rp = ref && ref.position
  if (!rp || !bot || typeof bot.blockAt !== 'function') return
  let cur = null
  try { cur = bot.blockAt(rp) } catch (_) { return }
  if (cur && typeof cur.name === 'string' && cur.name !== '' && cur.name.endsWith('air')) {
    throw new Error(`place reference is gone at ${rp.x},${rp.y},${rp.z} (ghost?)`)
  }
}

// Restore the issued hand after the feet-clear wait (vmzq.47, see the
// wrapper). Same kind reads as same hand — a twin stack places as well —
// and a snapshot whose slot no longer holds that kind is stale (a twin
// place consumed it): never equip whatever slid into the slot, fail with
// the names instead. Every restore is a won race the old code sent as a
// doomed packet, so it gets a log line plus the event metric.
async function reassertHand(bot, want) {
  if (!want || typeof want.name !== 'string') return
  let heldName = null
  try { heldName = bot.heldItem && bot.heldItem.name } catch (_) { return }
  if (heldName === want.name) return
  let slotName = null
  try {
    const slots = bot.inventory && bot.inventory.slots
    const s = slots && typeof want.slot === 'number' ? slots[want.slot] : null
    slotName = s && s.name
  } catch (_) { slotName = null }
  const interloper = heldName || 'nothing'
  const swapped = () => new Error(`place hand swapped during issue (want ${want.name}, held ${interloper})`)
  if (slotName !== want.name || typeof bot.equip !== 'function') throw swapped()
  try {
    await bot.equip(want, 'hand')
  } catch (_) { throw swapped() }
  try { heldName = bot.heldItem && bot.heldItem.name } catch (_) { heldName = null }
  if (heldName !== want.name) throw swapped()
  try { console.log(`place hand race won: restored ${want.name} over ${interloper}`) } catch (_) { /* log best-effort */ }
  try { metrics.events.inc({ event: 'place_hand_race' }) } catch (_) { /* metrics best-effort */ }
}

// Record every successful placement in ctx.placedByBot ("x,y,z", capped).
// Installed once per bot in createTicker; covers all place sites plus the
// pathfinder executor's own placements, so future code is tracked too.
// Deferred to the first spawn like installPlaceTiming (idkcraft-dahd: it
// silently never installed in prod). createTicker calls this one first, so
// the wraps compose as timing(track(raw)): the hold runs, then the tracked
// place. Ownership ends when the cell changes kind (dug, or a player swapped
// it), so a stale key never licenses someone else's block (revmux 01).
function trackPlaced(bot, ctx) {
  if (!bot || bot._placedTrackInstalled) return
  if (typeof bot.placeBlock !== 'function') {
    if (typeof bot.once === 'function') bot.once('spawn', () => trackPlaced(bot, ctx))
    return
  }
  bot._placedTrackInstalled = true
  if (typeof bot.on === 'function') {
    bot.on('blockUpdate', (oldB, newB) => {
      try {
        const set = ctx && ctx.placedByBot
        const p = (newB && newB.position) || (oldB && oldB.position)
        if (!(set instanceof Set) || !set.size || !p) return
        if (oldB && newB && oldB.type === newB.type) return // a door swinging stays ours
        const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
        set.delete(k)
        storagePlacements.get(ctx)?.delete(k)
        if (ctx.placedNames instanceof Map) ctx.placedNames.delete(k)
      } catch (_) { /* tracking never breaks the world view */ }
    })
  }
  try { console.log('trackPlaced: installed') } catch (_) { /* log best-effort */ }
  const orig = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, opts) => {
    const name = bot.heldItem?.name
    const dimension = process.env.BOT_BODY === 'baritone' && (name === 'composter' || name === 'chest' || name === 'crafting_table') && bot.game?.dimension
    let out
    if (opts?.guardedPlacement && typeof opts.canPlace === 'function' && process.env.BOT_BODY !== 'baritone') {
      // An already aimed Mineflayer placement can check its lease and
      // target immediately before the click without another await for look.
      if (!opts.canPlace()) throw Object.assign(new Error('placement superseded'), { code: 'STALE_INTERACTION' })
      out = await bot._placeBlockWithOptions(ref, face, { forceLook: 'ignore', swingArm: 'right' })
    } else out = await orig(ref, face, opts)
    try {
      const rp = ref && ref.position
      if (rp && face && typeof face.x === 'number' && ctx) {
        if (!(ctx.placedByBot instanceof Set)) ctx.placedByBot = new Set()
        if (!(ctx.placedNames instanceof Map)) ctx.placedNames = new Map()
        if (ctx.placedByBot.size >= 5000) {
          const oldest = ctx.placedByBot.values().next().value
          ctx.placedByBot.delete(oldest)
          ctx.placedNames.delete(oldest)
          storagePlacements.get(ctx)?.delete(oldest)
        }
        const k = `${Math.floor(rp.x + face.x)},${Math.floor(rp.y + face.y)},${Math.floor(rp.z + face.z)}`
        ctx.placedByBot.add(k)
        let laid = null
        try { laid = typeof bot.blockAt === 'function' && bot.blockAt(new Vec3(rp.x + face.x, rp.y + face.y, rp.z + face.z)) } catch (_) { laid = null }
        if (laid && typeof laid.name === 'string') ctx.placedNames.set(k, laid.name)
        else ctx.placedNames.delete(k)
        if (dimension && laid?.name === name && laid.position && bot.game?.dimension === dimension) {
          const column = bot.world?.getColumnAt?.(laid.position)
          if (column) {
            if (!storagePlacements.has(ctx)) storagePlacements.set(ctx, new Map())
            storagePlacements.get(ctx).set(k, { name, column: new WeakRef(column), dimension })
          }
        }
        // Prod acceptance grep (dahd): the set grows after an hour of work.
        ctx.placedTotal = (ctx.placedTotal || 0) + 1
        if (ctx.placedTotal % 100 === 0) console.log(`trackPlaced: placed=${ctx.placedTotal} placedByBot=${ctx.placedByBot.size}`)
      }
    } catch (_) { /* tracking never breaks a place */ }
    return out
  }
}

// Door state + crossing lane (moved from behaviours/home.js for idkcraft-6xno:
// the A* door reflex reads the same open state, so one copy serves both).
function doorOpen(block) {
  try {
    const props = block && typeof block.getProperties === 'function' && block.getProperties()
    return !!props && props.open === true
  } catch (_) {
    return false
  }
}

// Door-crossing lane (bv6): an open door leaves a 0.8125-wide gap beside its
// 0.1875 panel, so the 0.6 body crossing at cell centre clears the panel by
// ~1 cm — and a diagonal entry (the walk ends up to 1.5 off-centre, the legs
// cut corners at the 0.6 met radius) pushes the body INTO the panel face at
// a steep angle, where friction holds it: no slide, the unstick backs up and
// re-drives the same line, 60 ticks, failed:cannot-reach-home (two nights in
// a row on rig-m4, door left standing open). The lane is the free gap's
// centre — cell centre +/- half a panel — on the side AWAY from the open
// panel. Panel slices per mc-data collision boxes (prismarine-block): with
// open=true, north/left and south/right hug the west edge, north/right and
// south/left the east edge. North-wall doors cross along z, so only
// north/south facings lane; east/west (no z gap), closed, or unreadable
// doors read 0 and keep today's centre crossing.
const DOOR_LANE_DX = 0.09375
function doorLaneDX(block) {
  try {
    if (!block || !doorOpen(block)) return 0
    const props = typeof block.getProperties === 'function' && block.getProperties()
    if (!props) return 0
    const { facing, hinge } = props
    if (facing !== 'north' && facing !== 'south') return 0
    if (hinge !== 'left' && hinge !== 'right') return 0
    // Open panel on the west slice -> lane east of centre, and vice versa.
    const panelWest = (facing === 'north') === (hinge === 'left')
    return panelWest ? DOOR_LANE_DX : -DOOR_LANE_DX
  } catch (_) {
    return 0
  }
}


// Stuck dig cost ladder (moved from src/enclosed.js, shared by recover prims).
const KEEP = /(_bed|_door|chest|barrel|shulker_box|furnace|smoker|hopper|dispenser|dropper|_trapdoor|_gate|crafting_table)$/
const STUCK_GRACE_MS = 300000
function air(b) { return !!b && b.boundingBox === 'empty' && !/water|lava/.test(b.name) }
function log(m) { console.log(m) }
// Own build: a laid plan cell of our castle, our own placement, or our house box.
function ownBuild(ctx, b) {
  let props = null
  try { props = typeof b.getProperties === 'function' ? b.getProperties() : null } catch (_) { props = null }
  return (ctx.castle && castle.protects(ctx.castle, b.position, b.name, props)) || isOwnPlaced(ctx, b) ||
    inHouseFootprint(ctx.home, b.position) === true
}
// Natural terrain the work rules protect only for location (yard, apron,
// home zone): an enclosed body may dig it. Never a foreign build.
function natural(name) {
  return NATURAL_SOLID.has(name) || CLEAR_FLORA.has(name) || /(_ore|_leaves)$/.test(name)
}
// Owner rule (2026-11-15): when enclosed nothing is refused for ownership:
// null = free; 'nat' = protected-zone natural terrain; 'own' = own build
// (budgeted, re-laid); 'foreign' = anyone's build; 'keep' = container/bed/
// door. Only physics refuses: liquids, unbreakable, and the shared denyReason
// hazards (gravity overhead, submerged, under-feet, trap).
const UNBREAKABLE = /^(bedrock|barrier|end_portal_frame|end_portal|nether_portal|command_block|structure_block|jigsaw|reinforced_deepslate|light)$/
function breakable(bot, ctx, b) {
  if (air(b)) return null
  if (!b || /lava|water/.test(b.name)) return 'liquid'
  if (UNBREAKABLE.test(b.name) || (typeof b.hardness === 'number' && b.hardness < 0)) return 'unbreakable'
  // A finished castle's doors count as KEEP before denyReason is read.
  // Protect them and laid cells even for an ownOk route, except when trapped.
  if (ctx?.castle?.phase === 'complete' && !(ctx.enclosedUntil > Date.now()) &&
      (castleProtects(ctx.castle, b.position, b.name) ||
       (KEEP.test(b.name) && castle.inFootprint(ctx.castle, b.position)))) return 'protected'
  if (KEEP.test(b.name)) return 'keep'
  const d = denyReason(bot, b, ctx)
  // The enclosed window lifts the castle guard (denyReason enclosedOwn): a plan
  // cell still counts as own, so it stays budgeted and re-laid.
  if (!d) return ctx && ctx.castle && ctx.enclosedUntil > Date.now() && castle.protects(ctx.castle, b.position, b.name) ? 'own' : null
  if (d !== 'protected') return d
  return ownBuild(ctx, b) ? 'own' : natural(b.name) ? 'nat' : 'foreign'
}
// Cost per cell, cheapest first; foreign builds and containers are the last resort.
const COST = { null: 1, nat: 10, own: 100, foreign: 1000, keep: 10000 }
const OK = (r) => String(r) in COST

// Owner rule (2026-11-16): every stuck dig (recover prims too) rides this
// ladder. null = dig it, else the physical-danger reason that refuses. An own
// cell is queued for re-lay; any build cell opens the pathfinder's own-break
// window (ctx.ownBreakUntil: castle guardCastle / body v2 lists).
// Own cells are the last resort (prod bot3 2026-11-19: 35 plan cells dug by
// recover in an hour, 5 restored): only once enclosed.js found no walkable
// exit (ctx.enclosedUntil) or when the caller is itself a plan-cell approach
// (ownOk). Otherwise the body walks, sidesteps or digs non-plan blocks.
// Side-effect-free refusal (null = diggable): the recover menu asks it before offering a dig.
function stuckRefusal(bot, ctx, b, ownOk) {
  if (air(b)) return null
  const r = breakable(bot, ctx, b)
  if (!OK(r)) return r
  if (r === 'own' && !ownOk && !((ctx.enclosedUntil || 0) > Date.now())) return 'own-walkable'
  if (r === 'own' && relayedCount(ctx, b) >= RELAY_MAX) return 'relooped'
  return null
}
function stuckDeny(bot, ctx, b, ownOk) {
  const r = breakable(bot, ctx, b)
  if (!OK(r)) return r
  if (r === 'own' && !ownOk && !((ctx.enclosedUntil || 0) > Date.now())) return 'own-walkable'
  recoverNote(ctx, r === 'own' ? 'dugPlan' : 'dugOther')
  // Dig/re-lay loop (prod bot3: one castle stair dug 18x): an own cell re-laid RELAY_MAX times refuses.
  if (r === 'own' && relayedCount(ctx, b) >= RELAY_MAX) return 'relooped'
  if (r === 'own' || r === 'foreign' || r === 'keep') {
    ctx.ownBreakUntil = Date.now() + STUCK_GRACE_MS
    const c = b.position
    if (r === 'own') relay(ctx, b)
    log(`recover dig ${r} ${b.name} at ${c.x},${c.y},${c.z}`)
  }
  return null
}
// Ladder cost of one cell (air 0, refused Infinity): recover picks the cheapest side.
function stuckCost(bot, ctx, b) {
  if (air(b)) return 0
  const r = breakable(bot, ctx, b)
  if (r === 'own' && !((ctx.enclosedUntil || 0) > Date.now())) return Infinity // stuckDeny refuses it
  return OK(r) ? COST[String(r)] : Infinity
}
// 10-min recover tally: escapes (enclosed episodes), dug plan/other cells
// cleared by the stuck ladder (counted when cleared, not when the dig lands),
// pillar blocks placed by recover pillar_up.
const RECOVER_SUMMARY_MS = 10 * 60 * 1000
function recoverNote(ctx, k, now = Date.now()) {
  if (!ctx) return
  const s = ctx.recoverTally || (ctx.recoverTally = { at: now, escapes: 0, dugPlan: 0, dugOther: 0, pillar: 0 })
  s[k]++
  if (now - s.at < RECOVER_SUMMARY_MS) return
  log(`recover summary escapes=${s.escapes} dugPlan=${s.dugPlan} dugOther=${s.dugOther} pillar=${s.pillar}`)
  ctx.recoverTally = null
}
// An own cell we open is re-laid, not damage (castle progress: `castle relay escape=N`).
const RELAY_MAX = 3
const RELAY_MS = 1800000
function relayedCount(ctx, b) {
  const c = b.position
  const e = ctx.relayed && ctx.relayed.get(`${c.x},${c.y},${c.z}`)
  return e && Date.now() - e.t < RELAY_MS ? e.n : 0
}
function relay(ctx, b) {
  const c = b.position
  const k = `${c.x},${c.y},${c.z}`
  if (!ctx.relayed) ctx.relayed = new Map()
  ctx.relayed.set(k, { n: relayedCount(ctx, b) + 1, t: Date.now() })
  ctx.enclosedEscapes = (ctx.enclosedEscapes || []).slice(-63)
  ctx.enclosedEscapes.push({ x: c.x, y: c.y, z: c.z, name: b.name })
  ctx.castleCursor = 0 // the castle scan re-lays the opened plan cell
  ctx.castleScanAt = 0
}


module.exports = { isTreeLog, structureOwner, installDigGuard, BUILT_ONLY, breakable, COST, OK, stuckDeny, stuckRefusal, stuckCost, recoverNote, relay, KEEP, SAY_SAME_MS, say, clearGoal, issueGoal, botPos, isInside, atPos, canBreak, denyReason, logDeny, trackPlaced, installPlaceTiming, CLEAR_FLORA, NATURAL_SOLID, farmDiggable, submergedAt, solidBelow, protectedReason, castleProtects, castleClears, RELOCATE, doorOpen, doorLaneDX, DOOR_LANE_DX, isOwnPlaced, isOwnComposter, isOwnStoragePlacement, inHouseFootprint, isInteractRef, yardDigBan, isWetDigName, natural }
