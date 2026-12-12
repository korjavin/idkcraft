'use strict'

// Keep loss history outside castle.blocked. A repair scan, another stack or
// a flowing water state change must not buy another set of attempts.
const records = new WeakMap()
const wet = new WeakMap()
const WINDOW = 120000
const HOLD = 30000
const LIMIT = 1024
const key = (bot, p) => `${bot.game?.dimension}:${p.x},${p.y},${p.z}`

function tracked(bot, p) {
  return records.get(bot)?.has(key(bot, p))
}

function record(bot, p, create) {
  let map = records.get(bot)
  if (!map && !create) return
  if (!map) records.set(bot, map = new Map())
  const k = key(bot, p)
  let r = map.get(k)
  if (r && r.expires <= Date.now()) {
    map.delete(k)
    r = null
  }
  if (create) {
    map.delete(k)
    if (map.size >= LIMIT) map.delete(map.keys().next().value)
    if (!r) r = { strikes: 0, until: 0 }
    r.expires = Date.now() + WINDOW
    map.set(k, r)
  }
  return r
}

function failed(bot, p) {
  const r = record(bot, p, true)
  r.landed = null
  r.strikes = Math.min(7, r.strikes + 1)
  if (r.strikes >= 3) {
    r.until = Date.now() + HOLD * 2 ** (r.strikes - 3)
    r.expires = r.until + WINDOW
  }
}

function landed(bot, p, name) {
  const r = record(bot, p, true)
  r.landed = name
  r.at = Date.now()
}

function forget(bot, p) {
  records.get(bot)?.delete(key(bot, p))
}

function observe(bot, p, name) {
  const r = record(bot, p)
  if (!r?.landed || !name) return
  if (r.landed !== name) failed(bot, p)
  else if (Date.now() - r.at >= HOLD) forget(bot, p)
}

function deferred(bot, p, item, name) {
  observe(bot, p, name)
  if (item?.endsWith('torch') && (name === 'water' || name === 'flowing_water' || name === 'bubble_column')) {
    const { x, y, z } = p
    wet.set(bot, { pos: { x, y, z }, dimension: bot.game?.dimension, expires: Date.now() + HOLD })
    return true
  }
  const until = record(bot, p)?.until
  return !!until && until > Date.now()
}

// Hint only. Recovery must re-read the obstacle and check source protection.
function wetTarget(bot) {
  const w = wet.get(bot)
  return w && w.dimension === bot.game?.dimension && w.expires > Date.now() ? w.pos : null
}

module.exports = { tracked, deferred, observe, landed, failed, forget, wetTarget }
