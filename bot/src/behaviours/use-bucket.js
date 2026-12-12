'use strict'

// Keep mineflayer's call unchanged. The V2 bridge checks the same intent
// again after pausing pathing and on the client thread.
module.exports = function useBucket(bot, expectedItem, expectedSource, canActivate) {
  if (process.env.BOT_BODY !== 'baritone') return bot.activateItem()
  if (bot.heldItem?.name !== expectedItem) throw new Error('bucket changed during aim')
  return bot.activateItem(false, { expectedItem, expectedSource, canActivate })
}
