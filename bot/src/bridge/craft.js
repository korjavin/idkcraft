// idkcraft-neuc.12: bot.craft / bot.recipesFor / bot.recipesAll for the
// Baritone body.
//
// A port of mineflayer lib/plugins/craft.js (4.39.0). recipesFor/recipesAll
// are the same pure functions over prismarine-recipe + bot.inventory (zero
// bridge traffic). craft() runs mineflayer's click sequence (pick up the
// ingredient, right-click one into each grid cell, put the rest back,
// take the result) through bot.clickWindow, looked up per click so
// craft.js's pacedCraft wrapper still paces table crafts. Shipped path:
// window clicks; the recipe-book fast path (clickRecipe) was not needed.
//
// Differences, all because the client is the model here:
// - the table opens through windows.js openBlock (window.open), not
//   activateBlock + once('windowOpen');
// - the result slot is filled by the server (the client never predicts
//   it), so before the grab we wait for the mod's slot push (window.slot,
//   or inventory.update for the 2x2 grid — the mod diffs slots 0..45)
//   instead of mineflayer's local updateSlot(0) fake;
// - no _syncWindow before the close: every click reply is the client's
//   menu, and a vanilla close hands grid leftovers back to the inventory.
//
// This file requires nothing outside bot/src/bridge/ (epic section 2).
'use strict'

const { withBaritonePaused } = require('./look')

// A transitive dep (via the pinned mineflayer), so a dynamic require like
// inventory.js's tryLoad keeps bridge-body's declared-dep scan honest.
const RECIPE_PKG = 'prismarine-recipe'

// Server round trip + one client tick diff; a grid the server rejected
// never fills the result slot.
const RESULT_WAIT_MS = 3000
const RESULT_POLL_MS = 25

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)) }

// mineflayer craft.js unusedRecipeSlots: the grid cells the shape leaves
// free (shapeless ingredients pop from the end).
function unusedRecipeSlots(recipe, w, h) {
  const slot = (x, y) => 1 + x + w * y
  const out = []
  if (!recipe.inShape) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.push(slot(x, y))
    return out
  }
  let y = 0
  for (; y < recipe.inShape.length; y++) {
    const row = recipe.inShape[y]
    let x = 0
    for (; x < row.length; x++) if (row[x].id === -1) out.push(slot(x, y))
    for (; x < w; x++) out.push(slot(x, y))
  }
  for (; y < h; y++) for (let x = 0; x < w; x++) out.push(slot(x, y))
  return out
}

function installCraft(bot, openBlock) {
  let recipeReg = null
  let Recipe = null
  // The handshake swaps bot.registry; reload on identity change.
  const recipeClass = () => {
    if (!Recipe || recipeReg !== bot.registry) {
      Recipe = require(RECIPE_PKG)(bot.registry).Recipe
      recipeReg = bot.registry
    }
    return Recipe
  }

  function requirementsMet(recipe, minResultCount, craftingTable) {
    if (recipe.requiresTable && !craftingTable) return false
    const craftCount = Math.ceil(minResultCount / recipe.result.count)
    for (const d of recipe.delta) {
      if (bot.inventory.count(d.id, d.metadata) + d.count * craftCount < 0) return false
    }
    return true
  }

  bot.recipesFor = (itemType, metadata, minResultCount, craftingTable) => {
    const min = minResultCount ?? 1
    return recipeClass().find(itemType, metadata).filter((r) => requirementsMet(r, min, craftingTable))
  }

  bot.recipesAll = (itemType, metadata, craftingTable) =>
    recipeClass().find(itemType, metadata).filter((r) => !r.requiresTable || craftingTable)

  async function waitResult(win, recipe, canContinue) {
    const deadline = Date.now() + RESULT_WAIT_MS
    for (;;) {
      if (canContinue && !canContinue()) return false
      const r = win.slots[0]
      if (r && r.type === recipe.result.id) return true
      if (Date.now() >= deadline) throw new Error(`craft: no ${recipe.result.id} in the result slot`)
      await sleepMs(RESULT_POLL_MS)
    }
  }

  async function restoreCraftCursor(win, preferred) {
    const stack = win.selectedItem
    if (!stack || win !== (bot.currentWindow || bot.inventory)) return
    const { inventoryStart, inventoryEnd } = win
    const candidate = preferred >= inventoryStart && preferred < inventoryEnd && !win.slots[preferred] ? preferred :
      win.firstEmptySlotRange(inventoryStart, inventoryEnd)
    if (candidate == null) throw new Error('craft: no verified room for its cursor')
    await bot.clickWindow(candidate, 0, 0, win)
    if (win.selectedItem) throw new Error('craft: cursor was not restored')
  }

  async function craftOnce(recipe, win, w, canContinue) {
    let originalSourceSlot = null
    const grid = Array.from({ length: w * w }, (_, i) => i + 1)
    if (canContinue && (win.selectedItem || grid.some(slot => win.slots[slot]))) return false
    const send = (slot, button) => canContinue ? bot.clickWindow(slot, button, 0, win, canContinue) : bot.clickWindow(slot, button, 0)
    const place = async (ing, dest) => {
      if (!ing || ing.id === -1) return
      const sel = win.selectedItem
      if (!sel || sel.type !== ing.id || (ing.metadata != null && sel.metadata !== ing.metadata)) {
        const src = win.findInventoryItem(ing.id, ing.metadata)
        if (!src) throw new Error('missing ingredient')
        if (originalSourceSlot == null) originalSourceSlot = src.slot
        await send(src.slot, 0)
      }
      await send(dest, 1)
    }
    try {
      const extra = unusedRecipeSlots(recipe, w, w)
      if (recipe.inShape) {
        for (let y = 0; y < recipe.inShape.length; y++) {
          const row = recipe.inShape[y]
          for (let x = 0; x < row.length; x++) await place(row[x], 1 + x + w * y)
        }
      }
      if (recipe.ingredients) for (const ing of recipe.ingredients) await place(ing, extra.pop())
      if (canContinue) await restoreCraftCursor(win, originalSourceSlot)
      else await bot.putSelectedItemRange(win.inventoryStart, win.inventoryEnd, win, originalSourceSlot)
      if (!await waitResult(win, recipe, canContinue)) return false
      if (canContinue) await send(0, 0)
      else await bot.putAway(0)
      return true
    } catch (error) {
      if (error?.code !== 'STALE_CRAFT') throw error
      return false
    } finally {
      // Only a guarded craft that found a clean grid owns these leftovers.
      // Finish its cursor/grid handback without a result or outside click.
      if (canContinue && win === (bot.currentWindow || bot.inventory)) {
        await restoreCraftCursor(win, originalSourceSlot)
        for (const slot of grid) if (win.slots[slot]) await bot.clickWindow(slot, 0, 1, win)
      }
    }
  }

  bot.craft = (recipe, count, craftingTable, options) => withBaritonePaused(bot, async () => {
    if (!recipe) throw new Error('craft: no recipe')
    const n = parseInt(count ?? 1, 10)
    if (recipe.requiresTable && !craftingTable) {
      throw new Error('Recipe requires craftingTable, but one was not supplied: ' + JSON.stringify(recipe))
    }
    let table = null
    try {
      if (options?.canCraft && !options.canCraft()) return
      if (craftingTable) {
        table = await openBlock(craftingTable)
        if (!String(table.type).startsWith('minecraft:crafting')) {
          throw new Error('crafting: non craftingTable used as craftingTable: ' + table.type)
        }
      } else if (bot.currentWindow) {
        await bot.closeWindow(bot.currentWindow) // 2x2 clicks must land in the inventory menu
      }
      if (options?.canCraft && !options.canCraft(table)) return
      const canContinue = options?.canCraft && (() => options.canCraft(table, true))
      for (let i = 0; i < n; i++) if (!await craftOnce(recipe, table || bot.inventory, table ? 3 : 2, canContinue)) break
    } finally {
      if (table && (!options?.canCraft || table === bot.currentWindow)) await bot.closeWindow(table)
    }
  })
}

module.exports = { installCraft, unusedRecipeSlots }
