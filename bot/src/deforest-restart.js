'use strict'

const fs = require('node:fs')
const Vec3 = require('vec3')
const { fileFor, worldDimensionKey } = require('./memory-location')
const { MAX_RADIUS } = require('./behaviours/deforest')

const file = username => fileFor(process.env, username) + '.deforest'
const owner = name => typeof name === 'string' && name.replace(/^\./, '').toLowerCase()
const server = () => JSON.stringify([process.env.MC_HOST || 'mc', process.env.MC_PORT || '25565'])

function valid(s, username) {
  const age = Date.now() - s?.at
  const configured = owner(process.env.OWNER_USERNAME?.trim())
  return configured && owner(s?.by) === configured && username && s.username === username &&
    s.server === server() && s.world && Number.isSafeInteger(s.at) && age >= 0 && age <= 120000 &&
    Number.isInteger(s.radius) && s.radius >= 1 && s.radius <= MAX_RADIUS &&
    [s.x, s.z].every(n => Number.isInteger(n) && Math.abs(n) + s.radius < 29999984) &&
    Number.isInteger(s.y) && s.y >= -64 && s.y < 320
}

// Only the SIGTERM handler writes this file. Never serialize targets,
// inventory accounting or permission to remove temporary blocks.
function save(bot, ctx) {
  const job = ctx?.deforest
  if (!job || job.tree || job.tidy || !ctx.work || ctx.paused || job.finishing || !job.world || job.world !== worldDimensionKey(bot)) return
  const { x, y, z } = job.center
  const s = { x, y, z, radius: job.radius, by: job.by, username: bot.username, world: job.world, server: server(), at: Date.now() }
  if (!valid(s, bot.username)) return
  const path = file(bot.username)
  const tmp = path + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(s))
  fs.renameSync(tmp, path)
  console.log('deforest saved for restart')
}

// Claim before parsing, including malformed or expired orders. A failed
// join loses the order instead of replaying it on a later connection.
function take(username) {
  const path = file(username)
  const claimed = path + '.claimed-' + process.pid
  try {
    fs.renameSync(path, claimed)
    const s = JSON.parse(fs.readFileSync(claimed, 'utf8'))
    if (valid(s, username)) return s
  } catch (_) { /* no usable marker */ } finally {
    try { fs.unlinkSync(claimed) } catch (_) {}
  }
}

function resume(bot, ticker, s) {
  if (!s || !valid(s, bot.username) || s.world !== worldDimensionKey(bot)) return
  const line = ticker.setDeforest({ by: s.by, radius: s.radius, restartCenter: new Vec3(s.x, s.y, s.z) })
  console.log('deforest restart: ' + line)
}

module.exports = { save, take, resume }
