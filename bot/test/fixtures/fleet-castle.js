'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const Vec3 = require('vec3')
const { createTicker, handleChat, advancePendingSearch } = require('../../src/index')
const castle = require('../../src/behaviours/castle')
const { stubBrain } = require('../../src/brain')

const names = ['BuilderA', 'BuilderB', 'BuilderC', 'BuilderD']
const owner = 'Alex'
const key = p => [p.x, p.y, p.z].map(Math.floor).join(',')

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-castle-'))
  const env = { BOT_BODY: 'baritone', BOT_FLEET: names.join(','), OWNER_USERNAME: owner, BOT_USERNAME: '', BOT_MEMORY_FILE: '' }
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const blocks = new Map()
  function client(name) {
    const item = { name: 'cobblestone', count: 128 }
    const bot = {
      username: name, game: { dimension: 'overworld' }, spawnPoint: new Vec3(0, 64, 0),
      entity: { position: new Vec3(2, 64, 2) }, time: { timeOfDay: 6000, day: 1 },
      players: { [owner]: { username: owner, entity: { position: new Vec3(0, 64, 0), yaw: Math.PI / 2 } } },
      chat(line) { this.chats.push(line) }, chats: [], placed: [], inventory: { items: () => [item] },
      on() {}, once() {}, clearControlStates() {}, world: { getBlock: () => null },
      pathfinder: { isMoving: () => false, stop() {}, setGoal(g) {
        this.goal = g
        if (g?.pos) bot.entity.position = new Vec3(g.pos.x + 1.5, g.pos.y, g.pos.z + 0.5)
      } },
      blockAt(p) {
        if (this.unloaded) return null
        const name = blocks.get(key(p)) || (p.y < 64 ? 'dirt' : 'air')
        return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
      },
      // h0lo.24: as mineflayer, equip holds the item and placeBlock lays the held one.
      async equip(it, dest) { if (dest === 'hand') this.heldItem = it },
      async placeBlock(ref, face) {
        const p = ref.position.plus(face)
        assert.equal(this.blockAt(p).name, 'air')
        // Never equipped (older scenes): the default stack. A tool or empty stack in hand places nothing.
        const held = this.heldItem || item
        if (!(held.count > 0) || /_(pickaxe|axe|shovel|sword)$/.test(held.name)) throw new Error(`cannot place ${held.name}`)
        this.placed.push(p)
        blocks.set(key(p), held.name)
        held.count--
      },
      buildCells() { assert.fail('shared project dispatched an exact-name schematic') },
      dig() { assert.fail('unexpected dig on the clean site') },
    }
    function activate() {
      process.env.BOT_USERNAME = name
      process.env.BOT_MEMORY_FILE = path.join(dir, name + '.json')
    }
    activate()
    const ticker = createTicker({ bot, brain: stubBrain })
    const ctx = bot._tickerCtx
    return {
      bot, ctx, ticker, activate, item,
      say(msg, from = owner) { activate(); handleChat(bot, ticker, from, msg) },
      async tickSearch() { activate(); await advancePendingSearch(bot, ticker, ctx) },
      async tickCastle() { activate(); castle(bot, ctx); await new Promise(resolve => setImmediate(resolve)) },
      restore() { activate(); return ticker.loadMemory() },
    }
  }
  return { blocks, dir, client }
}

// A required prep blocker is cleared since qxql.127.15. Worlds that test
// held prep keep their blocker as a prep cell in backoff instead.
function holdPrep(st, p, hold = true) {
  const { d } = require('../../src/castle').siteDimensions(st.rot, st.blueprintVersion)
  const k = `${st.blueprintVersion}:${1000000 + ((p.x - st.site.x) * d + (p.z - st.site.z)) * 80 + (p.y - st.site.y + 12)}`
  if (hold) st.blocked[k] = { until: Infinity, why: 'test hold' }
  else delete st.blocked[k]
}

module.exports = { setup, names, owner, key, holdPrep }
