'use strict'

const { randomUUID } = require('node:crypto')
const Vec3 = require('vec3')
const { FLAT_MAX_RADIUS, isLiquidName } = require('./behaviours/flat')

const AIR = new Set(['air', 'cave_air', 'void_air'])
const MAX_BATCH_COLUMNS = 32

function createJob(bot, feet, radius) {
  const { dimension, minY, height } = bot.game ?? {}
  const { x, y, z } = feet ?? {}
  const cx = Math.floor(x), cz = Math.floor(z), floorY = Math.floor(y)
  const maxY = minY + height - 1
  if (!Number.isInteger(radius) || radius < 1 || radius > FLAT_MAX_RADIUS ||
      ![cx - radius, cx + radius, cz - radius, cz + radius, floorY].every(Number.isSafeInteger) ||
      typeof dimension !== 'string' || !dimension ||
      !Number.isSafeInteger(minY) || !Number.isSafeInteger(height) || height < 1 ||
      !Number.isSafeInteger(maxY) || floorY < minY || floorY > maxY) return null

  return Object.freeze({
    id: randomUUID(), dimension, cx, cz, radius,
    minX: cx - radius, maxX: cx + radius, minZ: cz - radius, maxZ: cz + radius,
    minY: floorY, maxY,
  })
}

function blockedBy(block) {
  if (isLiquidName(block.name) || String(block.getProperties?.()?.waterlogged) === 'true') return 'liquid'
  if (block.diggable === false || block.hardness < 0) return 'unbreakable'
  return null
}

function scanColumn(bot, job, index, width) {
  const x = job.minX + Math.floor(index / width)
  const z = job.minZ + index % width
  const column = { index, x, z }
  if (bot.game?.dimension !== job.dimension) return { ...column, status: 'pending', reason: 'dimension' }
  if (bot.game.minY > job.minY || bot.game.minY + bot.game.height - 1 !== job.maxY) {
    return { ...column, status: 'pending', reason: 'world-height' }
  }

  const blocks = []
  for (let y = job.maxY; y >= job.minY; y--) {
    const position = new Vec3(x, y, z)
    const block = bot.blockAt(position, false)
    if (!block?.name) return { ...column, status: 'pending', reason: 'unknown-block' }
    if (!AIR.has(block.name)) {
      blocks.push({ position, name: block.name, stateId: block.stateId, blocker: blockedBy(block) })
    }
  }
  const status = blocks.some(block => block.blocker) ? 'blocked' : blocks.length ? 'ready' : 'clear'
  return { ...column, status, blocks }
}

// Each column is a live snapshot, ordered from highest to lowest. A pending
// column has no usable snapshot. Retry its index with a one-column batch.
// Executors must re-read a target before acting on a snapshot.
function scanBatch(bot, job, start = 0, limit = MAX_BATCH_COLUMNS) {
  const width = 2 * job.radius + 1
  const count = width * (job.maxX - job.minX + 1)
  if (!Number.isInteger(start) || start < 0 || start > count ||
      !Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid demolition scan batch')

  const end = Math.min(count, start + Math.min(limit, MAX_BATCH_COLUMNS))
  const columns = []
  for (let index = start; index < end; index++) columns.push(scanColumn(bot, job, index, width))
  return { jobId: job.id, columns, next: end < count ? end : null }
}

module.exports = { createJob, scanBatch }
