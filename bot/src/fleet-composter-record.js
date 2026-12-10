'use strict'

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const Vec3 = require('vec3')
const fleet = require('./fleet-castle')

const MAX_CLAIMS = 32
const PENDING_MS = 120000
const prefix = (bot, st) => fleet.filename(bot, fleet.ticketOf(st)) + '.composter'
const cell = p => [p?.x, p?.y, p?.z].every(Number.isSafeInteger)
const same = (a, b) => a?.x === b?.x && a?.y === b?.y && a?.z === b?.z
const binding = ['world', 'dimension', 'fleetProject', 'fleetId', 'blueprintVersion', 'rot']
const uuid = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function valid(claim, st) {
  return claim.v === 1 && uuid(claim.id) && typeof claim.owner === 'string' &&
    Number.isSafeInteger(claim.createdAt) && binding.every(k => claim[k] === st[k]) &&
    same(claim.site, st.site) && cell(claim.bank) && cell(claim.at) &&
    claim.bank.y === claim.at.y && Math.abs(claim.bank.x - claim.at.x) + Math.abs(claim.bank.z - claim.at.z) >= 1 &&
    Math.abs(claim.bank.x - claim.at.x) <= 2 && Math.abs(claim.bank.z - claim.at.z) <= 2 &&
    Number.isSafeInteger(claim.bankState) && Number.isSafeInteger(claim.floorState)
}

// Each immutable claim, result, and witnessed retirement has an atomic
// link. Concurrent publishers must win the same predecessor's next slot.
function snapshot(bot, st) {
  if (!fleet.isCurrent(bot, st)) return { error: true }
  try {
    const base = prefix(bot, st)
    let file = base
    let last = null
    for (let i = 0; i < MAX_CLAIMS; i++) {
      const claim = read(file)
      if (!claim) return { last, next: file }
      if (!valid(claim, st)) return { error: true }
      const result = read(file + '.result')
      if (result && (result.id !== claim.id || result.owner !== claim.owner ||
          !['placed', 'cancelled'].includes(result.status))) return { error: true }
      const retired = result?.status === 'placed' && read(file + '.retired')
      if (retired && retired.id !== claim.id) return { error: true }
      last = { claim, status: retired ? 'retired' : result?.status || 'pending', file }
      file = base + '.after-' + claim.id
    }
  } catch (_) { /* unreadable shared state never grants permission */ }
  return { error: true }
}

function link(file, value) {
  const tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
    fs.linkSync(tmp, file)
    return true
  } catch (_) { return false } finally {
    try { fs.rmSync(tmp, { force: true }) } catch (_) { /* private temporary file */ }
  }
}

function claim(bot, st, previous, proposal) {
  const state = snapshot(bot, st)
  if (state.error || (state.last && !['cancelled', 'retired'].includes(state.last.status)) ||
      state.last?.claim.id !== previous?.claim.id || state.last?.status !== previous?.status) return null
  const record = {
    ...Object.fromEntries(binding.map(k => [k, st[k]])), ...proposal, site: st.site,
    v: 1, id: randomUUID(), owner: bot.username, createdAt: Date.now(),
  }
  if (!valid(record, st) || !link(state.next, record)) return null
  return record
}

function pending(bot, st, record) {
  const { last } = snapshot(bot, st)
  return last?.status === 'pending' && last.claim.id === record.id && last.claim.owner === bot.username ? last : null
}

function finish(bot, st, record, status) {
  const job = pending(bot, st, record)
  return !!job && link(job.file + '.result', { id: record.id, owner: bot.username, status })
}

function expire(bot, st, previous) {
  const { last } = snapshot(bot, st)
  if (!last || last.claim.id !== previous.claim.id || last.status !== 'pending' ||
      Date.now() - last.claim.createdAt < PENDING_MS) return false
  const p = last.claim.at
  const live = bot.blockAt(new Vec3(p.x, p.y, p.z))
  if (!['air', 'cave_air', 'void_air'].includes(live?.name)) return false
  return link(last.file + '.result', { id: last.claim.id, owner: last.claim.owner, status: 'cancelled' })
}

function retire(bot, st, previous) {
  const { last } = snapshot(bot, st)
  if (!last || last.claim.id !== previous.claim.id || last.status !== 'placed') return false
  const p = last.claim.at
  const live = bot.blockAt(new Vec3(p.x, p.y, p.z))
  if (!Number.isSafeInteger(live?.stateId) || typeof live.name !== 'string' || live.name === 'composter') return false
  return link(last.file + '.retired', { id: last.claim.id })
}

module.exports = { snapshot, claim, pending, finish, expire, retire, same }
