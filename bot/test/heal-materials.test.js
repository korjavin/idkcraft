'use strict'

// idkcraft-mhv0.4: heal brings its own material without new scars: a
// remembered chest first, else a dirt borrow column (dig 3, refill 2 cobble +
// 1 dirt). Interrupted borrows stay in the scar ledger; nothing anywhere ->
// infeasible.
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const heal = require('../src/behaviours/heal')
const scars = require('../src/scars')
const { isFinished } = require('../src/step')

const OLD = -10 * 60 * 1000
const day = { time: 'day' }

function world({ pack = {}, chest = null } = {}) {
  const blocks = new Map()
  const k = (x, y, z) => `${x},${y},${z}`
  const at = (p) => {
    const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
    const name = blocks.get(k(x, y, z)) || (y < 61 ? 'stone' : y < 63 ? 'dirt' : y === 63 ? 'grass_block' : 'air')
    return { name, position: new Vec3(x, y, z), boundingBox: /air|torch|water/.test(name) ? 'empty' : 'block' }
  }
  const inv = { ...pack }
  const ctx = { scars: [], stepGen: 1, step: 'heal', chests: [] }
  const set = (x, y, z, name) => {
    const old = at({ x, y, z })
    blocks.set(k(x, y, z), name)
    scars.onBlockUpdate(bot, ctx, old, at({ x, y, z }))
  }
  const bot = {
    username: 'HealBot',
    entity: { position: new Vec3(20.5, 64, 20.5) },
    game: { dimension: 'overworld' },
    players: {},
    entities: {},
    blockAt: at,
    chat: () => {},
    inventory: { items: () => Object.entries(inv).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) },
    pathfinder: {
      goal: null,
      setGoal(g) { // teleport: arrive at once
        this.goal = g
        if (g?.tidyWalk && g.x === 0 && g.z === 0) { bot.entity.position = new Vec3(1.5, 64, 0.5); return }
        if (g && Number.isFinite(g.x)) bot.entity.position = new Vec3(g.x + 0.5, Number.isFinite(g.y) ? g.y : 64, g.z + 0.5)
      },
    },
    dig: async (b) => {
      const p = b.position
      set(p.x, p.y, p.z, 'air')
      inv.dirt = (inv.dirt || 0) + 1 // grass and dirt both drop dirt
      bot.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5) // falls in, picks the drop up
      if (bot.dieAfter && --bot.dieAfter === 0) throw new Error('disconnected')
    },
    buildCells: (name, o, cells) => {
      for (const c of cells) {
        if (!(inv[c.block] > 0)) continue
        inv[c.block]--
        set(o.x + c.dx, o.y + c.dy, o.z + c.dz, c.block)
      }
      const p = bot.entity.position
      if (Math.floor(p.x) === o.x && Math.floor(p.z) === o.z) bot.entity.position = new Vec3(p.x, o.y + cells.length, p.z) // pillared out of the shaft
      return Promise.resolve({ placed: cells.length, missing: 0 })
    },
    openChest: async () => {
      const window = {
        containerItems: () => Object.entries(chest).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: name })),
        withdraw: async (type, _m, n) => { chest[type] -= n; inv[type] = (inv[type] || 0) + n },
        close: async () => {},
      }
      return window
    },
  }
  // one ledgered 1x1x2 pit at 0,62..63,0
  for (const y of [62, 63]) {
    blocks.set(k(0, y, 0), 'air')
    ctx.scars.push({ x: 0, y, z: 0, dim: 'overworld', name: y === 63 ? 'grass_block' : 'dirt', cause: 'dig', t: Date.now() + OLD })
  }
  bot.entity.position = new Vec3(10.5, 64, 10.5)
  if (chest) {
    blocks.set(k(12, 64, 12), 'chest')
    ctx.chests.push({ x: 12, y: 64, z: 12, at: Date.now(), contents: { ...chest } })
  }
  return { bot, ctx, blocks, inv, k, at }
}

const settle = () => new Promise((r) => setTimeout(r, 5))
async function run(w, n = 40) {
  for (let i = 0; i < n && !isFinished(w.ctx.stepStatus); i++) { heal(w.bot, w.ctx); await settle() }
}

beforeEach(() => { heal._reset(); heal.PICKUP_MS = 0 })

test('empty pack + chest with cobble and dirt -> feasible, withdraws, fills', async () => {
  const w = world({ chest: { cobblestone: 40, dirt: 20 } })
  assert.equal(heal.healWhy(day, w.bot, w.ctx), null)
  await run(w)
  assert.equal(w.ctx.stepStatus, 'done')
  assert.notEqual(w.at({ x: 0, y: 62, z: 0 }).name, 'air')
  assert.equal(w.at({ x: 0, y: 63, z: 0 }).name, 'dirt')
  assert.equal(w.ctx.scars.length, 0)
})

test('no dirt anywhere + cobble -> borrow column yields dirt, surface unchanged, pit healed', async () => {
  const w = world({ pack: { cobblestone: 40 } })
  w.bot.dig = ((orig) => async (b) => { w.dug = (w.dug || 0) + 1; return orig(b) })(w.bot.dig)
  await run(w)
  assert.equal(w.ctx.stepStatus, 'done')
  assert.equal(w.at({ x: 0, y: 63, z: 0 }).name, 'dirt') // pit top filled with borrowed dirt
  assert.equal(w.dug, 3)
  // the borrow column: 2 cobble under 1 dirt, no air left, no ledger entry
  const col = [...w.blocks.entries()].filter(([, n]) => n === 'cobblestone' || n === 'dirt').map(([key]) => key.split(',').map(Number)).filter(([x, , z]) => x || z)
  assert.equal(col.length, 3)
  const [x, , z] = col[0]
  assert.deepEqual([61, 62, 63].map((y) => w.at({ x, y, z }).name), ['cobblestone', 'cobblestone', 'dirt'])
  assert.equal(w.ctx.scars.length, 0)
  assert.equal(w.inv.dirt || 0, 1) // +2 borrowed, 1 spent on the pit top
})

test('interrupted borrow leaves the open cells in the scar ledger', async () => {
  const w = world({ pack: { cobblestone: 40 } })
  w.bot.dieAfter = 2
  heal(w.bot, w.ctx); await settle() // approach pit
  heal(w.bot, w.ctx); await settle() // lower pit cell filled
  heal(w.bot, w.ctx); await settle() // walk + borrow flight dies after 2 digs
  await settle()
  const open = w.ctx.scars.filter((e) => e.x || e.z)
  assert.equal(open.length, 2)
  assert.ok(open.every((e) => e.cause === 'dig'))
})

test('a preempted borrow digs no further', async () => {
  const w = world({ pack: { cobblestone: 40 } })
  let digs = 0
  const dig = w.bot.dig
  // fight engages inside work mode: step, generation and body owner stay put, only fightId changes
  w.bot.dig = async (b) => { digs++; await dig(b); w.ctx.fightId = 7 }
  for (let i = 0; i < 4; i++) { heal(w.bot, w.ctx); await settle() }
  assert.equal(digs, 1)
  assert.equal(w.ctx.step, 'heal')
})

test('a chest trip ending next to its own hole still fills it', async () => {
  const w = world({ chest: { cobblestone: 40, dirt: 20 } })
  w.ctx.chests[0].x = 2; w.ctx.chests[0].z = 0 // chest 2 blocks from the pit
  w.blocks.delete(w.k(12, 64, 12)); w.blocks.set(w.k(2, 64, 0), 'chest')
  w.ctx.scars = w.ctx.scars.filter((e) => e.y === 62)
  await run(w)
  assert.ok(Math.hypot(w.bot.entity.position.x - 0.5, w.bot.entity.position.z - 0.5) < scars.LEFT_DIST) // trip ended inside LEFT_DIST
  assert.notEqual(w.at({ x: 0, y: 62, z: 0 }).name, 'air')
})

test('a borrow column never sits next to a structure block', async () => {
  const w = world({ pack: { cobblestone: 40 } })
  w.blocks.set(w.k(11, 64, 10), 'chest') // player chest beside the bot's own column
  await run(w)
  const col = [...w.blocks.entries()].filter(([, n]) => n === 'cobblestone').map(([key]) => key.split(',').map(Number)).filter(([x, , z]) => x || z)
  assert.ok(col.length > 0)
  for (const [x, , z] of col) assert.ok(Math.max(Math.abs(x - 11), Math.abs(z - 10)) > 1, `column ${x},${z} beside the chest`)
})

test('no cobble and no dirt anywhere -> infeasible, no stall', () => {
  const w = world()
  assert.equal(heal.healWhy(day, w.bot, w.ctx), 'heal: no fill blocks')
})

test('heal approaches distant scars without editing before issuing a local batch', async () => {
  const w = world({ pack: { cobblestone: 40, dirt: 20 } })
  w.bot.pathfinder.setGoal = function (g) { this.goal = g }
  heal(w.bot, w.ctx)
  assert.equal(w.bot.pathfinder.goal.tidyWalk, true)
  assert.equal(w.ctx.buildCellsInFlight, undefined)
  assert.equal(w.at({ x: 0, y: 62, z: 0 }).name, 'air')
  w.bot.entity.position = new Vec3(2.5, 64, 0.5)
  await run(w)
  assert.equal(w.bot.pathfinder.goal, null)
  assert.equal(w.at({ x: 0, y: 63, z: 0 }).name, 'dirt')
})

test('zero fills after a chest trip with no floor defer another withdrawal', async () => {
  const w = world({ chest: { dirt: 22, cobblestone: 10 } })
  heal(w.bot, w.ctx)
  await settle()
  assert.ok(w.inv.dirt > 0)
  w.blocks.set(w.k(0, 61, 0), 'air')
  await run(w)
  assert.equal(w.ctx.heal.why, 'no-floor')
  assert.equal(w.ctx.scars.length, 2)
  assert.equal(heal.healWhy(day, w.bot, w.ctx), 'heal: nothing fillable right now')
  assert.equal(heal.healWhy(day, w.bot, w.ctx, Date.now() + 301000), null)
})
