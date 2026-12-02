'use strict'

const fs = require('node:fs')
const { createHash } = require('node:crypto')
const fleet = require('./fleet-castle')
const blueprint = require('./castle')

const xz = p => `${p.x},${p.z}`
const xyz = p => `${p.x},${p.y},${p.z}`
const integer = Number.isSafeInteger

function sameProject(doc, st) {
  return doc && ['world', 'dimension', 'fleetProject', 'fleetId', 'rot', 'blueprintVersion'].every(k => doc[k] === st[k]) &&
    ['x', 'y', 'z'].every(k => integer(doc.site?.[k]) && doc.site[k] === st.site[k])
}

function validSoil(name, props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return false
  if (name === 'dirt') return Object.keys(props).length === 0
  return name === 'grass_block' && Object.keys(props).length === 1 && props.snowy === false
}

// The scope stays installed even when its permit is revoked. Scope and permit
// are written by the operator on shared storage. A receipt consumes one XYZ
// independent of either file's lifetime and of a particular builder process.
function read(bot, st) {
  if (!st?.fleetId || !st.world || !st.dimension) return null
  let base, scope
  try {
    base = fleet.filename(bot, fleet.ticketOf(st))
    if (!base) return { error: 'fleet location unavailable' }
    scope = JSON.parse(fs.readFileSync(base + '.caps-scope.json', 'utf8'))
  } catch (e) { return e.code === 'ENOENT' ? null : { error: 'unreadable cap scope' } }
  const { w, d } = blueprint.siteDimensions(st.rot, st.blueprintVersion)
  if (!sameProject(scope, st) || !Array.isArray(scope.columns) || scope.columns.length === 0 || scope.columns.length > w * d ||
      !scope.columns.every(p => Array.isArray(p) && p.length === 2 && p.every(integer) &&
        p[0] >= st.site.x && p[0] < st.site.x + w && p[1] >= st.site.z && p[1] < st.site.z + d)) return { error: 'invalid cap scope' }
  const columns = new Set(scope.columns.map(p => p.join(',')))
  try {
    if (columns.size !== scope.columns.length) throw Error()
    const bytes = fs.readFileSync(base + '.caps-permit.json')
    const signature = createHash('sha256').update(bytes).digest('hex')
    if (signature !== scope.permitSha256) throw Error()
    const permit = JSON.parse(bytes)
    if (!sameProject(permit, st) || !Array.isArray(permit.caps) || permit.caps.length !== columns.size) throw Error()
    const caps = new Map()
    for (const c of permit.caps) {
      if (!c || ![c.x, c.y, c.z].every(integer) || c.y < st.site.y || c.y > st.site.y + blueprint.siteTop(st.blueprintVersion) || !validSoil(c.name, c.properties) ||
          !columns.has(xz(c)) || caps.has(xz(c))) throw Error()
      caps.set(xz(c), c)
    }
    return { base, columns, caps, signature }
  } catch (_) { return { columns, error: 'cap permit unavailable or revoked' } }
}

function inspect(policy, c, block) {
  if (!policy || (policy.columns && !policy.columns.has(xz(c)))) return null
  if (policy.error) return { reason: policy.error }
  const cap = policy.caps.get(xz(c))
  if (cap.y !== c.y || c.prep !== 'cut' || c.optionalYard || c.recurrent || c.changedGrade) return { reason: 'outside approved soil cap' }
  try {
    if (block?.name !== cap.name || !integer(block.stateId) || !validSoil(block.name, block.getProperties())) return { reason: 'approved soil state changed' }
    const receipt = policy.base + '.caps-used-' + xyz(c)
    if (fs.statSync(receipt, { throwIfNoEntry: false })) return { reason: 'soil cap already dispatched' }
    return { receipt }
  } catch (_) { return { reason: 'unreadable soil cap' } }
}

function consume(receipt) {
  try {
    fs.closeSync(fs.openSync(receipt, 'wx', 0o600))
    return true
  } catch (_) { return false }
}

module.exports = { read, inspect, consume }
