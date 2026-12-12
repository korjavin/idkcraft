'use strict'

// Option probe registry (idkcraft-h0lo.5). A row splits "is it feasible"
// from "start it": probe(bot, ctx, facts, env) -> { feasible, why, cost, gain }
// is pure (no applyChoice, no pathfinder call, no ctx writes, no new terrain
// scans); start(bot, ctx, facts, env) is the executor with its own fresh
// guard. goal.js and castle fill the registry at load.
const { startDecisionCall } = require('./metrics')
const ROWS = []
const TIMING_LABELS = new Map([
  'supply-bank', 'supply-quarry', 'pick-craft', 'full-pack-bank',
  'wall-access', 'departure', 'clear-blocker', 'relocate-stance',
].map(id => [id, `optionProbe.${id}`]))

function register(row) {
  const i = ROWS.findIndex(r => r.id === row.id)
  if (i >= 0) ROWS[i] = row
  else ROWS.push(row)
}

function rows(tier) { return ROWS.filter(r => !tier || r.tier === tier) }

function probeAll(bot, ctx, facts, env, tier) {
  return rows(tier).map(r => {
    const end = startDecisionCall(bot, TIMING_LABELS.get(r.id) ?? 'optionProbe')
    try { return { id: r.id, ...r.probe(bot, ctx, facts, env) } } catch (_) {
      return { id: r.id, feasible: false, why: 'probe-error' }
    } finally { end?.() }
  })
}

// Registry order is the decision order: the first row whose start runs wins.
function startFirst(bot, ctx, facts, env, tier) {
  for (const r of rows(tier)) {
    const out = r.start(bot, ctx, facts, env)
    if (out) return out
  }
  return null
}

const ledger = verdicts => verdicts.map(v => `${v.id}:${v.feasible ? 'yes' : `no:${v.why}`}`).join(',')

module.exports = { register, rows, probeAll, startFirst, ledger }
