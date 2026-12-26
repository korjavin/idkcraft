'use strict'

// One short-lived progress record per roster slot on shared bot-memory.
// Records never authorize a cut or carry coordinates to another bot. The
// last worker re-surveys its own order after the distributed first pass.
const fs = require('node:fs')
const path = require('node:path')
const fleet = require('./fleet-castle')
const { fileFor, safeName, worldDimensionKey } = require('./memory-location')
const JOIN = 4000, LIVE = 15000

function crew(bot, by, center, radius, kind = 'tidy') {
  if (fleet.role(bot) !== 'member') return null
  const names = fleet.roster().filter(n => n === bot.username || bot.players?.[n])
  if (names.length < 2) return null
  const slot = names.indexOf(bot.username)
  const dir = path.dirname(fileFor(process.env, bot.username))
  const file = n => path.join(dir, '.tidy-' + safeName(n))
  const order = JSON.stringify([kind, worldDimensionKey(bot), bot.game.dimension, by, center, radius])
  const start = Date.now()
  const record = { order, start, at: start, slot }
  const out = file(bot.username)
  let local = false
  function write() {
    record.at = Date.now()
    try {
      fs.writeFileSync(out + '.tmp', JSON.stringify(record))
      fs.renameSync(out + '.tmp', out)
    } catch { local = true }
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    write()
  } catch { return null }

  // Keep the entire height of a patch column or support on one body.
  if (local) return null
  const owns = ({ x, z }) => ((x * (names.length - 1) + z) % names.length + names.length) % names.length === slot
  function heartbeat() {
    const age = Date.now() - record.at
    if (age > LIVE) return false
    if (age >= 3000) write()
    return true
  }
  function finish(counts) {
    Object.assign(record, counts, { done: Date.now() })
    write()
  }
  function poll() {
    const now = Date.now()
    if (local) return [record]
    if (now - start < JOIN) return null
    const peers = [record]
    for (const name of names) {
      if (name === bot.username) continue
      try {
        const r = JSON.parse(fs.readFileSync(file(name), 'utf8'))
        if (r.order === order && Math.abs(r.start - start) <= JOIN) peers.push(r)
      } catch { /* not participating */ }
    }
    const done = peers.filter(r => r.done).sort((a, b) => b.done - a.done || b.slot - a.slot)
    if (done[0]?.slot !== slot) return false
    // A worker still travelling will run its own last pass. Allow a
    // stopped or disconnected body to expire before relinquishing it.
    if (peers.some(r => !r.done && now - r.at <= LIVE)) return now - record.done > LIVE ? false : null
    return done
  }
  return { owns, heartbeat, finish, poll, slot }
}

module.exports = { crew }
