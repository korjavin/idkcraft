'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const blueprint = require('./castle')
const { fileFor, worldKey } = require('./memory-location')

function roster() {
  return String(process.env.BOT_FLEET || '').split(',').map(n => n.trim()).filter(Boolean)
}

function role(bot) {
  const names = roster()
  if (names.length < 2 || process.env.BOT_STANDALONE === '1') return 'solo'
  return process.env.BOT_BODY === 'baritone' && names.includes(bot.username) ? 'member' : 'listener'
}

function memberIndex(bot) {
  return Math.max(0, roster().indexOf(bot.username))
}

function placementSlot(bot) {
  const names = roster()
  const own = names.indexOf(bot.username)
  const pos = bot.entity?.position
  if (own < 0 || !pos) return null
  for (const name of names) {
    if (name === bot.username) continue
    const peer = bot.players?.[name]?.entity?.position
    if (peer && Math.hypot(peer.x - pos.x, peer.y - pos.y, peer.z - pos.z) <= 12) return { index: own, size: names.length }
  }
  return null
}

function location(bot) {
  const memoryWorld = worldKey(bot)
  const dimension = bot.game?.dimension
  if (!memoryWorld || typeof dimension !== 'string' || !dimension) throw new Error('world or dimension unknown')
  const world = JSON.stringify([process.env.LEVEL || '', memoryWorld])
  const dir = path.dirname(fileFor(process.env, bot.username))
  const hash = createHash('sha256').update(JSON.stringify([world, dimension])).digest('hex')
  return { world, dimension, prefix: path.join(dir, `.fleet-castle-${hash}-`) }
}

function closed(file) {
  try { fs.statSync(file + '.closed'); return true } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

// An explicit broadcast forget closes exactly the generation its recipient saw.
// Old proposals and late forgets can never replace or remove a newer project.
function begin(bot, version) {
  const { world, dimension } = location(bot)
  const ticket = { world, dimension, generation: 1 }
  // The tower has its own generation so forgetting it cannot retire
  // the fleet castle that is still the members' residence.
  if (blueprint.isLighthouse(version)) ticket.tower = true
  // Legacy towers occupy a numbered castle file. Leave it current for
  // its workers, but use the next castle generation for new orders.
  for (;;) {
    const current = read(bot, ticket)
    if (!current?.closed && (ticket.tower || !blueprint.isLighthouse(current?.blueprintVersion))) break
    ticket.generation++
  }
  return ticket
}

function filename(bot, ticket) {
  const { world, dimension, prefix } = location(bot)
  if (ticket.world !== world || ticket.dimension !== dimension || !Number.isSafeInteger(ticket.generation) || ticket.generation < 1) return null
  return prefix + (ticket.tower ? 'tower-' : '') + ticket.generation
}

function read(bot, ticket) {
  const file = filename(bot, ticket)
  if (!file || closed(file)) return { closed: true }
  let a
  try {
    const content = fs.readFileSync(file, 'utf8')
    if (!content) return { closed: true } // stop won before any validated proposal
    a = JSON.parse(content)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  if (!a || a.world !== ticket.world || a.dimension !== ticket.dimension || a.fleetProject !== ticket.generation ||
      typeof a.fleetId !== 'string' || !/^[0-9a-f-]{36}$/.test(a.fleetId) ||
      ![a.site?.x, a.site?.y, a.site?.z].every(Number.isSafeInteger) ||
      !Number.isInteger(a.rot) || a.rot < 0 || a.rot > 3 || !Number.isInteger(a.blueprintVersion) ||
      blueprint.blueprintOf(a.blueprintVersion).version !== a.blueprintVersion) throw new Error('invalid fleet castle')
  const upgrade = blueprint.hallVersion(a.blueprintVersion)
  if (upgrade && fs.statSync(file + '.hall', { throwIfNoEntry: false })) {
    a.remodelFrom = a.blueprintVersion
    const style = fs.readFileSync(file + '.hall', 'utf8')
    if (style && style !== 'gothic') throw new Error('invalid fleet castle style')
    a.blueprintVersion = blueprint.remodelVersion(a.remodelFrom, style)
    if (!a.blueprintVersion) throw new Error('unsupported fleet castle style')
  }
  return closed(file) ? { closed: true } : a
}

function publish(bot, ticket, proposal) {
  const current = read(bot, ticket)
  if (current) return current
  const file = filename(bot, ticket)
  const fleetId = randomUUID()
  const tmp = file + '.' + fleetId
  const anchor = { ...proposal, ...(ticket.tower && { fleetTower: true }), publishedAt: Date.now(), world: ticket.world, dimension: ticket.dimension, fleetProject: ticket.generation, fleetId }
  // link is atomic and fails on EEXIST. A crash before linking leaves only
  // a private temp file, even when every container has the same process ID.
  fs.writeFileSync(tmp, JSON.stringify(anchor), { flag: 'wx' })
  try {
    try { fs.linkSync(tmp, file) } catch (err) { if (err.code !== 'EEXIST') throw err }
  } finally { fs.unlinkSync(tmp) }
  fs.rmSync(file + '.searching', { force: true })
  const winner = read(bot, ticket)
  if (!winner) throw new Error('fleet castle publication unavailable')
  return winner
}

// A slow, productive scan can outlast another member's entire local search.
// The timestamp grants waiters a short grace without electing a publisher.
function noteSearch(bot, ticket) {
  const file = filename(bot, ticket)
  if (file) fs.closeSync(fs.openSync(file + '.searching', 'w'))
}

function lastSearch(bot, ticket) {
  const file = filename(bot, ticket)
  return file && fs.statSync(file + '.searching', { throwIfNoEntry: false })?.mtimeMs
}

function retire(bot, ticket) {
  const file = filename(bot, ticket)
  if (!file) return
  try { fs.writeFileSync(file + '.closed', '', { flag: 'wx' }) } catch (err) { if (err.code !== 'EEXIST') throw err }
}

function cancelSearch(bot, ticket) {
  const file = filename(bot, ticket)
  if (!file) return
  // Only a pending search is cancelled. A published project stays resumable.
  try { fs.closeSync(fs.openSync(file, 'wx')) } catch (err) { if (err.code !== 'EEXIST') throw err }
}

function ticketOf(st) {
  return { world: st.world, dimension: st.dimension, generation: st.fleetProject, ...(st.fleetTower && { tower: true }) }
}

function status(bot, st) {
  try {
    const ticket = ticketOf(st)
    if (!filename(bot, ticket)) return 'away'
    const a = read(bot, ticket)
    if (!a || a.closed || a.fleetId !== st.fleetId || a.rot !== st.rot ||
        a.site.x !== st.site.x || a.site.y !== st.site.y || a.site.z !== st.site.z) return 'ended'
    if (a.remodelFrom && a.remodelFrom === st.blueprintVersion) return 'remodel'
    return a.blueprintVersion === st.blueprintVersion ? 'current' : 'ended'
  } catch (_) { return 'unavailable' }
}

// Opt-in per generation. Peers that miss the chat (including offline
// members) see the same layout without replacing the original anchor.
function remodel(bot, st, style = '') {
  if (!st?.fleetProject || st.phase !== 'prep' || st.adopted || !blueprint.hallVersion(st.blueprintVersion) || !isCurrent(bot, st)) return false
  const file = filename(bot, ticketOf(st))
  const version = blueprint.remodelVersion(st.blueprintVersion, style)
  if (!version || (style && style !== 'gothic') || st.site.y + blueprint.siteTop(version) - 2 > 319) return false
  // Publish the choice atomically. Empty markers are the original hall design.
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp, style, { flag: 'wx' })
  try {
    try { fs.linkSync(tmp, file + '.hall') } catch (err) { if (err.code !== 'EEXIST') throw err }
  } finally { fs.unlinkSync(tmp) }
  return true
}

// Access chains and permits bind to exact plan indices and version.
function workFile(bot, st) {
  const file = filename(bot, ticketOf(st))
  return file && st.remodelFrom ? file + '.hall' : file
}

function isCurrent(bot, st) {
  return role(bot) === 'member' && status(bot, st) === 'current'
}

module.exports = { roster, role, memberIndex, placementSlot, begin, filename, read, publish, noteSearch, lastSearch, retire, cancelSearch, ticketOf, status, isCurrent, remodel, workFile }
