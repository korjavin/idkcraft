'use strict'

const path = require('node:path')
const DIR_DEFAULT = '/app/memory'

function safeName(name) {
  const s = typeof name === 'string' && name ? name : 'IdkBot'
  return (s.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64) || 'IdkBot')
}

function fileFor(env, username) {
  try {
    const e = env || {}
    if (typeof e.BOT_MEMORY_FILE === 'string' && e.BOT_MEMORY_FILE) return e.BOT_MEMORY_FILE
    return path.join(DIR_DEFAULT, `${safeName(username)}.json`)
  } catch (_) {
    return path.join(DIR_DEFAULT, 'IdkBot.json')
  }
}

// World identity: world spawn is fixed per world (mineflayer exposes no
// level name/seed, so spawn coords are the key, plus the level name when a
// future bot exposes one). A moved spawn or a fresh world on the same
// ground reads as a new world — accepted: memory then skips a run instead
// of misleading it.
function worldKey(bot) {
  try {
    const parts = []
    const lvl = bot && bot.game && typeof bot.game.levelName === 'string' ? bot.game.levelName : null
    if (lvl) parts.push(`level:${lvl}`)
    const sp = bot && bot.spawnPoint
    if (sp && typeof sp.x === 'number' && typeof sp.z === 'number') {
      parts.push(`spawn:${Math.round(sp.x)},${Math.round(sp.y || 0)},${Math.round(sp.z)}`)
    }
    return parts.length ? parts.join('|') : null
  } catch (_) {
    return null
  }
}

function worldDimensionKey(bot) {
  const world = worldKey(bot)
  const dimension = bot.game?.dimension
  if (!world || typeof dimension !== 'string' || !dimension) return null
  return JSON.stringify([process.env.LEVEL || '', world, dimension])
}

module.exports = { fileFor, safeName, worldKey, worldDimensionKey }
