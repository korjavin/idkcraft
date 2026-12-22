'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { fileFor, worldDimensionKey } = require('./memory-location')

const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z
const point = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)

function scope(bot) {
  const world = worldDimensionKey(bot)
  if (!world) throw new Error('unknown farm world')
  const hash = createHash('sha256').update(world).digest('hex')
  return path.join(path.dirname(fileFor(process.env, bot.username)), '.fleet-farm-' + hash)
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return null
  }
}

// Like fleet castles, publish a complete immutable record or read the winner.
function claim(file, value) {
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx' })
  try { fs.linkSync(tmp, file) } catch (e) {
    if (e.code !== 'EEXIST') throw e
  } finally { fs.unlinkSync(tmp) }
  return read(file)
}

// There is no shared chat ID. Group deliveries to this world by speaker and
// time, never by each listener's potentially stale view of the speaker.
function order(bot, by, at) {
  const base = scope(bot)
  const prefix = path.basename(base) + '.order-'
  const n = fs.readdirSync(path.dirname(base)).reduce((max, name) =>
    name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)) ? Math.max(max, Number(name.slice(prefix.length))) : max, 0)
  const now = Date.now()
  let record = n && read(base + '.order-' + n)
  if (!record || now - record.time > 10000) {
    if (!point(at)) return null
    record = claim(base + '.order-' + (n + 1), { by, at, time: now })
  }
  if (!point(record.at) || record.by !== by || !Number.isSafeInteger(record.time) || Math.abs(now - record.time) > 10000) return null
  return record.at
}

// The owner's point alone is insufficient. Survey can fall back to another
// footprint when a chunk is missing, a building overlaps or a peer has begun.
function plot(bot, at, proposal) {
  const file = scope(bot) + `.plot-${at.x}-${at.y}-${at.z}`
  const site = proposal ? claim(file, { x: proposal.x, y: proposal.y, z: proposal.z }) : read(file)
  if (site && !point(site)) throw new Error('invalid farm plot')
  return site
}

module.exports = { order, plot, same }
