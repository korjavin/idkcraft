'use strict'

const { setTimeout: delay } = require('node:timers/promises')
const { isFinished, stepGen } = require('../step')
const { INTERACT_REACH } = require('./packroom')

const crops = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots' }
const saplings = new Set(['oak_sapling', 'birch_sapling', 'spruce_sapling', 'jungle_sapling', 'acacia_sapling', 'cherry_sapling'])
const attempts = new WeakMap()
const meal = item => item?.name === 'bone_meal' && item.count > 0 &&
  item.hasCustomComponents === false && !item.customName && !item.nbt
const count = (bot, name) => bot.inventory.items().reduce((n, it) => n + (it.name === name ? it.count : 0), 0)

// Only boost a new stage-zero sapling. Leave a clear trunk and crown, and
// never accelerate a neighbouring player's 2x2 planting.
function clearSpace(bot, at) {
  for (let y = 0; y <= 7; y++) {
    for (let x = -2; x <= 2; x++) {
      for (let z = -2; z <= 2; z++) {
        if ((x || y || z) && bot.blockAt(at.offset(x, y, z))?.name !== 'air') return false
      }
    }
  }
  return true
}

function prepare(bot, ctx, gen, soil, seed) {
  const tree = saplings.has(seed)
  const name = tree ? seed : crops[seed]
  if (!name || attempts.get(ctx) === gen || bot.heldItem?.name !== seed || !bot.inventory.items().some(meal)) return
  const at = soil.position.offset(0, 1, 0)
  const column = bot.world.getColumnAt(at)
  const dimension = bot.game.dimension
  const before = count(bot, seed)
  const { step, lastGoalKey } = ctx
  if (tree ? !['gather', 'reforest'].includes(step) : !['farm', 'farmbuild'].includes(step)) return
  const state = tree ? step : 'farm'
  const owner = ctx[state]
  if (!column || !dimension || !owner || before < 1 || !['air', 'cave_air'].includes(bot.blockAt(at)?.name)) return
  const active = () => ctx.work && !ctx.paused && !ctx.retreat && !ctx.breath && !ctx.eatInFlight &&
    ctx.body?.owner === 'work' && ctx.step === step && stepGen(ctx) === gen && !isFinished(ctx.stepStatus) &&
    ctx.lastGoalKey === lastGoalKey && owner === ctx[state] && bot.game.gameMode !== 'creative' &&
    !bot.currentWindow && !bot.inventory.selectedItem && !bot.usingHeldItem && !bot.isSleeping &&
    bot.game.dimension === dimension && bot.world.getColumnAt(at) === column
  if (!active()) return

  // Reject even a same-state replacement across the equip or look await.
  let replaced = false
  const changed = (old, next) => {
    if (next?.position && at.equals(next.position) && (next.name !== name || old?.name === name)) replaced = true
  }
  bot.on('blockUpdate', changed)
  return {
    close: () => bot.removeListener('blockUpdate', changed),
    async use() {
      // Inventory and chunk updates arrive separately from the planting RPC.
      for (let tick = 0; tick < 6 && active() && !replaced; tick++) {
        if (count(bot, seed) === before - 1 && bot.blockAt(at)?.name === name) break
        await delay(50)
      }
      const block = bot.blockAt(at)
      const props = block?.getProperties()
      if (!Number.isInteger(block?.stateId) || ![0, '0'].includes(tree ? props?.stage : props?.age)) return
      const pose = bot.entity.position.clone()
      const item = bot.inventory.items().find(meal)
      const total = count(bot, 'bone_meal')
      const valid = () => {
        const live = bot.blockAt(at)
        return active() && !replaced && bot.entity.onGround && !bot.pathfinder.isMoving() &&
          pose.distanceTo(bot.entity.position) < 0.1 &&
          bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(at.offset(0.5, 0.5, 0.5)) <= INTERACT_REACH &&
          count(bot, seed) === before - 1 && count(bot, 'bone_meal') === total &&
          live?.name === name && live.stateId === block.stateId && bot.canSeeBlock(live) &&
          bot.blockAt(soil.position)?.name === (tree ? soil.name : 'farmland') && (!tree || clearSpace(bot, at))
      }
      if (!item || !valid() || attempts.get(ctx) === gen) return
      attempts.set(ctx, gen)
      await bot.equip(item, 'hand')
      if (!meal(bot.heldItem) || !valid()) return
      const { slot, count: held } = bot.heldItem
      const canActivate = () => meal(bot.heldItem) && bot.heldItem.slot === slot && bot.heldItem.count === held && valid()
      const reply = await bot.activateBlock(block, undefined, undefined, { requirePrimaryUse: true, canActivate })
      if (reply?.attempted === false) return
      for (let tick = 0; tick < 6 && active() && count(bot, 'bone_meal') === total; tick++) await delay(50)
      if (!active()) return
      const after = bot.blockAt(at)
      const grew = after?.name === name && Number(after.getProperties()[tree ? 'stage' : 'age']) > 0
      console.log(`fertilize plant=${name} consumed=${count(bot, 'bone_meal') === total - 1} growth=${grew}`)
    },
  }
}

// Keep the original planting flight and verdict, including on an uncertain
// click. Never schedule a revisit or claim an existing plant by proximity.
async function plantAndFeed(bot, ctx, gen, soil, seed, plant) {
  if (process.env.BOT_BODY !== 'baritone') return plant()
  let proof
  try { proof = prepare(bot, ctx, gen, soil, seed) } catch (_) { /* no proof */ }
  try {
    await plant()
    if (proof) await proof.use().catch(() => {})
  } finally {
    proof?.close()
  }
}

module.exports = { plantAndFeed }
