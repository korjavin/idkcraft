'use strict'

// Temporary-block ledger (idkcraft-h0lo.64): every scaffold block the body
// places under or beside itself while not building (Baritone allowPlace
// towers/bridges on v2, pathfinder scaffolds on v1, pillar_up, retreat
// pillars, tree-climb pillars, fence step blocks) lands in ctx.litter
// {x,y,z,name,dim,reason,t}, persisted by memory.js. The tidy step digs the
// entries back top-down once the bot has left them (or they are 10 min old).
// Only ledger blocks are ever removed (owner 2026-12-11: no map sweep); an
// entry whose cell changed kind (dug, or a player swapped it) is dropped.
// shortcut: placement is inferred from a blockUpdate next to the feet (no
// bridge place event), so a player placing scaffold material right under the
// bot while it walks would be ledgered; add a mod-side place event if seen.

const castle = require('./castle')
const reach = require('./reach')

const SCAFFOLD = /^(dirt|coarse_dirt|cobblestone|cobbled_deepslate|netherrack|stone|andesite|diorite|granite|tuff|deepslate|[a-z_]+_planks)$/
// Steps whose placements are the work itself (blueprints, fills, torches, chests).
const BUILD_STEPS = new Set(['castle', 'build', 'farmbuild', 'flat', 'fun', 'light', 'beds', 'sitebed', 'stockpile'])
const MAX = 500
const LEFT_MS = 30 * 1000 // left behind: due once this old and the bot walked off
const LEFT_DIST = 5
const OLD_MS = 10 * 60 * 1000 // idle sweep age
const RANGE = 64
const MAX_FAILS = 3

const key = (p) => `${p.x},${p.y},${p.z}`

function ledger(ctx) { // write path
  if (!Array.isArray(ctx.litter)) ctx.litter = []
  return ctx.litter
}

function isAir(b) {
  return !b || b.boundingBox === 'empty'
}

// Planned structures are never ledgered (and never dug by tidy).
function planned(ctx, pos, name, reason) {
  try {
    const towerAccess = reason === 'lighthouse-access'
    if (towerAccess && castle.inFootprint(ctx.castleShelf, pos)) return true
    if (castle.anyCastle(ctx, (c) => {
      // Fleet grading fills shallow holes two blocks deep. Recovery pillars
      // in that band now support the courtyard, even on restored receipts.
      if (reason === 'pillar_up' && c.fleetProject && !castle.isLighthouse(c.blueprintVersion) &&
          pos.y < c.site.y && pos.y >= c.site.y - 2 &&
          castle.inFootprint(c, { ...pos, y: c.site.y })) return true
      // A scaffold sealing a moat face is now part of the bank or floor.
      if (c.fleetProject && !castle.isLighthouse(c.blueprintVersion) && castle.groundCell(c, pos)) {
        const { at } = castle.absPlan(c.site, c.rot, c.blueprintVersion)
        const { x, y, z } = pos
        const dig = (a, b, d) => at.get(`${a},${b},${d}`)?.kind === 'dig'
        if (dig(x, y + 1, z) || dig(x + 1, y, z) || dig(x - 1, y, z) ||
            dig(x, y, z + 1) || dig(x, y, z - 1)) return true
      }
      if (!castle.inFootprint(c, pos)) return false
      if (!towerAccess || !castle.isLighthouse(c.blueprintVersion)) return true
      const k = key(pos)
      return castle.absPlan(c.site, c.rot, c.blueprintVersion).at.has(k) || castle.decorPlan(c.site, c.rot, c.blueprintVersion).at.has(k)
    })) return true
    if (ctx.farmBuild && require('./farm-plan').protects(ctx.farmBuild, pos, name)) return true
    if (require('./behaviours/util').inHouseFootprint(ctx.home, pos)) return true
  } catch (_) { return true }
  return false
}

function carries(bot, name) {
  if (bot.heldItem && bot.heldItem.name === name) return true
  try { return bot.inventory.items().some((s) => s.name === name) } catch (_) { return false }
}

function tempReason(ctx) {
  if (ctx.recovery) return ctx.recovery.action || 'recover'
  if (ctx.retreat) return 'retreat'
  if (ctx.unstickRestore) return null // h0lo.73: refilling dug terrain, not scaffold
  if (ctx.unstickLadder) return 'unstick' // h0lo.70: ladder scaffold during a build step is still temporary
  if (ctx.flat || BUILD_STEPS.has(ctx.step)) return null
  return ctx.step || 'move'
}

function onBlockUpdate(bot, ctx, oldB, newB, now = Date.now()) {
  const p = (newB && newB.position) || (oldB && oldB.position)
  if (!p) return
  const pos = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  const list = Array.isArray(ctx.litter) ? ctx.litter : [] // created on the first record only (a pre-restore save must not wipe the file)
  const k = key(pos)
  const dim = (bot.game && bot.game.dimension) || null
  const at = list.findIndex((e) => key(e) === k && (!e.dim || !dim || e.dim === dim))
  if (at >= 0) {
    if (newB && newB.name === list[at].name) return
    list.splice(at, 1) // dug or swapped: no longer ours
    return
  }
  if (!newB || !isAir(oldB)) return
  const fill = ctx.apronFill
  if (fill && fill.dim === dim && fill.name === newB.name && key(fill) === k) return
  if (ctx.deforest?.walk && !ctx.deforest.paused && !ctx.recovery && !ctx.retreat) return // requires confirmed placements, never proximity guesses
  const lighthouse = !ctx.unstickRestore && ctx.step === 'castle' && castle.isLighthouse(ctx.castle?.blueprintVersion)
  const attempt = ctx.towerPlacement
  const ownTowerPlace = !ctx.unstickRestore && attempt && attempt.dimension === bot.game?.dimension &&
    attempt.name === newB.name && key(attempt.pos) === k
  const towerAccess = ownTowerPlace || (lighthouse && reach.nearTarget(ctx, pos, now))
  if (!SCAFFOLD.test(newB.name) && !ownTowerPlace) return
  const feet = bot.entity && bot.entity.position
  // An exact outstanding click also covers late updates after the bot
  // moves away or the final stack disappears from inventory.
  if (!ownTowerPlace) {
    if (!feet || !carries(bot, newB.name)) return
    const dy = pos.y - Math.floor(feet.y)
    if (Math.abs(pos.x - Math.floor(feet.x)) > 1 || Math.abs(pos.z - Math.floor(feet.z)) > 1 || dy < -2 || dy > 0) return
  }
  const reason = towerAccess ? 'lighthouse-access' : tempReason(ctx)
  if (!reason || planned(ctx, pos, newB.name, reason)) return
  if (ctx.step === 'heal' && ctx.heal && ctx.heal.fill && ctx.heal.fill.has(k)) return // mhv0.2: a scar fill, not scaffold
  if (list.length >= MAX) list.shift()
  if (list !== ctx.litter) ctx.litter = list
  list.push({ ...pos, name: newB.name, dim, reason, t: now })
  markOwn(ctx, k, newB.name)
}

// Own scaffold: the dig guard's own-placement exemption covers it.
function markOwn(ctx, k, name) {
  if (!(ctx.placedByBot instanceof Set)) ctx.placedByBot = new Set()
  if (!(ctx.placedNames instanceof Map)) ctx.placedNames = new Map()
  ctx.placedByBot.add(k)
  ctx.placedNames.set(k, name)
}

function install(bot, ctx) {
  if (!bot || bot._litterInstalled || typeof bot.on !== 'function') return
  // After trackPlaced's listener (it defers to spawn too), which drops the
  // placedByBot key on every kind change, the placement itself included.
  if (typeof bot.placeBlock !== 'function') {
    if (typeof bot.once === 'function') bot.once('spawn', () => install(bot, ctx))
    return
  }
  bot._litterInstalled = true
  bot.on('blockUpdate', (oldB, newB) => {
    try { onBlockUpdate(bot, ctx, oldB, newB) } catch (_) { /* tracking never breaks the world view */ }
  })
}

// Entries the tidy step should dig now, nearest first.
function due(bot, ctx, now = Date.now()) {
  const list = Array.isArray(ctx && ctx.litter) ? ctx.litter : []
  const feet = bot && bot.entity && bot.entity.position
  if (!feet || !list.length) return []
  const dim = (bot.game && bot.game.dimension) || null
  const out = []
  for (const e of list) {
    if ((e.fails || 0) >= MAX_FAILS || (e.dim && dim && e.dim !== dim)) continue
    const h = Math.hypot(e.x + 0.5 - feet.x, e.z + 0.5 - feet.z)
    if (h > RANGE || Math.abs(e.y - feet.y) > RANGE) continue
    const age = now - e.t
    // tidy's own climb helpers are due at once: cleared in the same session.
    if (e.reason === 'tidy' || age >= OLD_MS || (age >= LEFT_MS && h >= LEFT_DIST)) out.push({ e, h })
  }
  return out.sort((a, b) => a.h - b.h).map((o) => o.e)
}

// Restored entries: valid shape only.
function entriesOf(v) {
  if (!Array.isArray(v)) return []
  return v.filter((e) => e && [e.x, e.y, e.z, e.t].every(Number.isFinite) && typeof e.name === 'string')
    .slice(-MAX)
    .map((e) => ({ x: e.x, y: e.y, z: e.z, name: e.name, dim: typeof e.dim === 'string' ? e.dim : null, reason: String(e.reason || 'move'), t: e.t, ...(e.fails ? { fails: e.fails | 0 } : {}) }))
}

module.exports = { install, onBlockUpdate, markOwn, due, entriesOf, planned, ledger, SCAFFOLD, BUILD_STEPS, OLD_MS, LEFT_MS, LEFT_DIST, RANGE, MAX_FAILS }
