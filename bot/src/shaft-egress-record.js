'use strict'

const fs = require('node:fs')
const { fileFor, worldDimensionKey } = require('./memory-location')

function read(bot, suffix) {
  const file = fileFor(process.env, bot.username) + suffix
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return null
  }
}

function write(bot, suffix, value) {
  const file = fileFor(process.env, bot.username) + suffix
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { flush: true, mode: 0o600 })
    fs.renameSync(tmp, file)
    return true
  } catch (e) {
    console.log(`shaft egress journal write failed (${e.code || 'unknown'})`)
    return false
  }
}

function receipt(bot, block, project) {
  const world = worldDimensionKey(bot)
  const p = block?.position
  if (bot.supportsGuardedDig !== true || !world || typeof project !== 'string' || !project || !p || !Number.isSafeInteger(block.stateId) ||
      ![p.x, p.y, p.z].every(Number.isSafeInteger) || block.boundingBox !== 'block' ||
      bot.registry?.blocksByName?.[block.name]?.defaultState !== block.stateId) return false
  return write(bot, '.shelter-shaft-cap', {
    v: 1, world, project, owner: bot.username, source: 'server-confirmed',
    cap: { x: p.x, y: p.y, z: p.z, name: block.name, state: block.stateId },
  })
}

module.exports = { read, write, receipt }
