'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createJob, scanBatch } = require('../src/demolition')

function world() {
  const reads = []
  const cells = new Map()
  const bot = {
    game: { dimension: 'overworld', minY: -64, height: 384 },
    blockAt({ x, y, z }) {
      reads.push([x, y, z])
      const key = [x, y, z].join(',')
      return cells.has(key) ? cells.get(key) : { name: 'air' }
    },
  }
  return { bot, reads, cells }
}

test('freezes radius-one bounds and finds isolated debris from the ceiling to feet level', () => {
  const { bot, reads, cells } = world()
  const feet = { x: -0.2, y: 63.9, z: -16.3 }
  const job = createJob(bot, feet, 1)
  assert.notEqual(job.id, createJob(bot, feet, 1).id)
  feet.x = 100
  assert.throws(() => { job.minY = 62 }, TypeError)
  cells.set('-2,319,-18', { name: 'scaffolding', stateId: 123, boundingBox: 'empty' })
  cells.set('-2,63,-18', { name: 'stone_bricks', stateId: 234 })
  cells.set('-2,62,-18', { name: 'dirt' })
  cells.set('0,260,-16', { name: 'oak_planks' })
  cells.set('-1,200,-17', { name: 'cave_air' })
  cells.set('-1,199,-17', { name: 'void_air' })

  const first = scanBatch(bot, job, 0, 4)
  const second = scanBatch(bot, job, first.next, 5)
  assert.equal(first.jobId, job.id)
  assert.equal(first.next, 4)
  assert.equal(second.next, null)
  const columns = [...first.columns, ...second.columns]
  assert.deepEqual(columns.map(({ x, z }) => [x, z]), [
    [-2, -18], [-2, -17], [-2, -16], [-1, -18], [-1, -17], [-1, -16],
    [0, -18], [0, -17], [0, -16],
  ])
  assert.deepEqual(columns[0].blocks.map(({ position, name, stateId }) => [position.y, name, stateId]), [
    [319, 'scaffolding', 123], [63, 'stone_bricks', 234],
  ])
  assert.equal(columns[8].blocks[0].position.y, 260)
  assert.equal(columns[4].status, 'clear')
  assert.equal(reads.length, 9 * (319 - 63 + 1))
  assert.ok(reads.every(([, y]) => y >= 63 && y <= 319))
})

test('reports pending columns and rescans them without carrying over partial data', () => {
  const { bot, cells } = world()
  const job = createJob(bot, { x: 16, y: 62, z: 0 }, 1)
  cells.set('15,319,-1', null)
  cells.set('15,300,0', { name: 'oak_planks' })
  cells.set('15,299,0', null)
  const { columns } = scanBatch(bot, job, 0, 3)
  assert.deepEqual(columns.map(c => c.status), ['pending', 'pending', 'clear'])
  assert.equal(columns[1].reason, 'unknown-block')
  assert.equal(columns[1].blocks, undefined)

  cells.delete('15,299,0')
  const retry = scanBatch(bot, job, columns[1].index, 1)
  assert.equal(retry.columns[0].status, 'ready')
  assert.equal(retry.columns[0].blocks[0].name, 'oak_planks')
})

test('reports liquid and unbreakable blocks with their positions', () => {
  const { bot, cells } = world()
  const job = createJob(bot, { x: 1, y: 0, z: 1 }, 1)
  cells.set('0,80,0', { name: 'lava', diggable: false })
  cells.set('0,79,0', { name: 'water' })
  cells.set('0,78,0', { name: 'bubble_column' })
  cells.set('0,77,0', { name: 'oak_stairs', getProperties: () => ({ waterlogged: true }) })
  cells.set('0,76,0', { name: 'barrier', hardness: -1 })
  cells.set('0,75,0', { name: 'bedrock', diggable: false })
  const [column] = scanBatch(bot, job, 0, 1).columns
  assert.equal(column.status, 'blocked')
  assert.deepEqual(column.blocks.map(b => [b.position.y, b.blocker]), [
    [80, 'liquid'], [79, 'liquid'], [78, 'liquid'], [77, 'liquid'],
    [76, 'unbreakable'], [75, 'unbreakable'],
  ])
})

test('rejects feet outside the build height', () => {
  const { bot } = world()
  assert.equal(createJob(bot, { x: 0, y: 320, z: 0 }, 1), null)
  assert.equal(createJob(bot, { x: 0, y: -64.1, z: 0 }, 1), null)
})

test('pauses outside the captured dimension or world height and caps oversized batches', () => {
  const { bot, reads } = world()
  const job = createJob(bot, { x: 0, y: 319, z: 0 }, 64)
  bot.game.dimension = 'the_nether'
  assert.equal(scanBatch(bot, job, 0, 1).columns[0].reason, 'dimension')
  bot.game.dimension = job.dimension
  bot.game.height -= 16
  assert.equal(scanBatch(bot, job, 0, 1).columns[0].reason, 'world-height')
  assert.equal(reads.length, 0)
  bot.game.height += 16
  const batch = scanBatch(bot, job, 0, 1000)
  assert.equal(batch.columns.length, 32)
  assert.equal(batch.next, 32)
  assert.equal(reads.length, 32)
})

test('skip only live empty sections and see new high blocks on rescan', () => {
  const { bot, cells, reads } = world()
  const chunk = new (require('prismarine-chunk')('1.21.4'))({ minY: -64, worldHeight: 384 })
  bot.world = { getColumn: () => chunk }
  const job = createJob(bot, { x: 1, y: 64, z: 1 }, 1)
  chunk.setBlockStateId({ x: 0, y: 70, z: 0 }, 1)
  cells.set('0,70,0', { name: 'stone' })
  assert.equal(scanBatch(bot, job, 0, 1).columns[0].blocks.length, 1)
  assert.equal(reads[0][1], 79)
  chunk.setBlockStateId({ x: 0, y: 319, z: 0 }, 1)
  cells.set('0,319,0', { name: 'stone' })
  assert.equal(scanBatch(bot, job, 0, 1).columns[0].blocks.length, 2)
})
