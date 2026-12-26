'use strict'

const { unload } = require('./demolition-storage')
const { INTERACT_REACH } = require('./behaviours/packroom')
const { restoreStorageCursor } = require('./behaviours/field-storage')

const furnace = new Set(['furnace', 'blast_furnace', 'smoker'])
const sizes = { chest: 27, trapped_chest: 27, barrel: 27, dispenser: 9, dropper: 9, hopper: 5 }
const unsupported = new Set(['ender_chest', 'brewing_stand', 'decorated_pot', 'crafter',
  'chiseled_bookshelf', 'jukebox', 'lectern', 'campfire', 'soul_campfire', 'beehive', 'bee_nest'])
const shulker = name => /(^|_)shulker_box$/.test(name)
const isContainer = name => furnace.has(name) || Object.hasOwn(sizes, name) || shulker(name) || unsupported.has(name)
const blocked = reason => ({ ready: false, reason })

function inside(job, p) {
  return p.x >= job.minX && p.x <= job.maxX && p.z >= job.minZ && p.z <= job.maxZ &&
    p.y >= job.minY && p.y <= job.maxY
}

// Require a complete pair and a matching window before declaring a chest empty.
function slots(bot, job, p, block) {
  if (furnace.has(block.name)) return 3
  if (shulker(block.name)) return 27
  if (!['chest', 'trapped_chest'].includes(block.name)) return sizes[block.name]
  const type = block.getProperties?.()?.type
  if (type === 'single') return 27
  const neighbours = [p.offset(1, 0, 0), p.offset(-1, 0, 0), p.offset(0, 0, 1), p.offset(0, 0, -1)]
  let pairs = 0
  for (const q of neighbours) {
    const other = bot.blockAt(q)
    if (!other?.name) return 0
    if (other.name !== block.name) continue
    if (!inside(job, q)) return 0
    pairs++
  }
  return pairs === 1 ? 54 : !pairs && !type ? 27 : 0
}

// Limit the time holding the fleet storage lock and source window. Leave
// a free slot for cursor recovery or storage supplies on multi-stack runs.
const BATCH = 12
const matches = (i, item) => i.type === item.type && (i.metadata ?? null) === (item.metadata ?? null)
const count = (bot, item) => bot.inventory.items().reduce((n, i) => n + (matches(i, item) ? i.count : 0), 0)

// Only confirmed inventory gains become cargo. Keep separate receipts even
// when the bridge merges two stacks. Both must respect the same pack floor.
function receive(bot, state, item, before) {
  const got = Math.min(item.count, count(bot, item) - before)
  if (got > 0) {
    state.cargo ??= []
    const keep = state.cargo.find(i => matches(i, item))?.keep ?? before
    state.cargo.push({ ...item, count: got, keep })
  }
}

async function evacuate(bot, ctx, job, p, state, controls) {
  const active = () => controls.active() && bot.game.dimension === job.dimension
  if (!active()) return blocked('cancelled')
  if (!state.cargo) {
    const block = bot.blockAt(p)
    if (!block?.name) return blocked('unknown-block')
    // c4o4: only a container must lie in the area; the job's own scaffold
    // outside it (a bridge or pillar approach) is dug back like any step.
    if (!inside(job, p) && !isContainer(block.name)) return { ready: true }
    if (!inside(job, p)) return blocked('outside')
    const supported = () => {
      if (p.y === job.maxY) return true
      const above = bot.blockAt(p.offset(0, 1, 0))
      return !!above?.name && !isContainer(above.name)
    }
    if (!supported()) return blocked('container-support')
    if (!isContainer(block.name)) return { ready: true }
    if (unsupported.has(block.name)) return blocked('unsupported-container')
    const size = slots(bot, job, p, block)
    if (!size) return blocked('unsafe-pair')
    const near = () => bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) <= INTERACT_REACH
    const valid = () => {
      const current = bot.blockAt(p)
      return active() && near() && supported() && current?.name === block.name &&
        current.stateId === block.stateId && slots(bot, job, p, current) === size
    }
    if (!near() && await controls.move(p) === false) return blocked('unreachable')
    if (!valid()) return blocked('stale-container')
    let pending, before, attempted = false, failed = false
    try {
      const oven = furnace.has(block.name)
      const window = await (oven ? bot.openFurnace(block) : bot.openChest(block))
      try {
        if (!valid() || window.inventoryStart !== size || !Array.isArray(window.slots) ||
            window.slots.length < size || window.slots.slice(0, size).includes(undefined) || window.selectedItem) return blocked('invalid-window')
        // Baritone updates the window and player inventory after each click.
        // Never issue overlapping transfers or reuse a stale slot snapshot.
        for (let n = 0; n < (oven ? 1 : BATCH); n++) {
          const index = window.slots.slice(0, size).findIndex(Boolean)
          if (index < 0) break
          if (!(bot.inventory.emptySlotCount() > (n ? 1 : 0))) {
            if (!n) return blocked('inventory-full')
            break
          }
          attempted = true
          pending = { ...window.slots[index] }
          before = count(bot, pending)
          if (oven) await window[['takeInput', 'takeFuel', 'takeOutput'][index]]()
          else await window.withdraw(pending.type, pending.metadata, pending.count, pending.nbt)
          if (!valid() || (bot.currentWindow && bot.currentWindow !== window) || window.selectedItem ||
              window.slots[index] || count(bot, pending) - before !== pending.count) break
          receive(bot, state, pending, before)
          pending = null
        }
      } finally {
        try { await restoreStorageCursor(bot, window, -1) } finally { await window.close() }
      }
    } catch (_) {
      // A refused click may still have moved items. Reconcile after the
      // cursor has been restored and bank those receipts before reopening.
      failed = true
    } finally {
      if (pending) receive(bot, state, pending, before)
    }
    if (!active()) return blocked('cancelled')
    if (failed) return blocked(state.cargo ? 'progress' : 'container-failed')
    if (!attempted) return valid() ? { ready: true } : blocked('stale-container')
    if (!state.cargo) return blocked('withdraw-failed')
  }
  // One deposit per tick. The next receipt starts at the same bank, even
  // if the pack is now full. A yielded walk leaves the queue untouched.
  const batch = state.cargo
  const item = batch[0]
  const available = Math.min(item.count, count(bot, item) - item.keep)
  const result = available > 0
    ? await unload(bot, ctx, job, { ...item, count: available }, controls)
    : { deposited: 0, reason: 'used-for-storage' }
  if (state.cargo !== batch) return blocked('cancelled') // death during transfer
  item.count = available - result.deposited
  if (item.count <= 0 || result.reason === 'used-for-storage') state.cargo.shift()
  if (!state.cargo.length) delete state.cargo
  return { ...blocked('progress'), ...result }
}

module.exports = { evacuate, isContainer }
