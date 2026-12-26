'use strict'

// Wait contract (idkcraft-h0lo.3): every idle return declares a reason class
// and a bound. wait() stamps ctx.wait = { reason, since, until }; the idle
// meter (stall-status) reads ctx.wait.reason. Leaf: requires nothing.
const REASONS = Object.freeze([
  'window-settle', 'castle-surface-route', 'castle-approach', 'quarry-return-owed', 'fleet-prep-scout', 'fleet-prep-wait', 'jev-work-pending',
  'shelter-fallback', 'shelter-exhausted',
  'bank-window', 'castle-survey', 'spawn-chunks', 'farm-builder-stop', 'shaft-hold', 'player-unseen', 'mode-change', 'hostile-cluster',
])
// shelter-hold: perched/dug-in/roofed until dawn is the shelter itself (h0lo.15).
const ALLOWED = Object.freeze(['sleep', 'paused', 'owner-stay', 'nobody-online', 'shelter-hold']) // uncapped
const MAX_MS = 30_000
const DEFAULT_MS = 5_000

// Tick start: last tick's wait moves aside; a tick that declares none ends it.
function begin(ctx) {
  ctx.waitPrev = ctx.wait || null
  ctx.wait = null
}

// The tick took another decision than the one that declared the wait.
function clear(ctx) { ctx.wait = null }

function wait(ctx, reason, maxMs = DEFAULT_MS, now = Date.now()) {
  if (!REASONS.includes(reason) && !ALLOWED.includes(reason)) throw new Error(`wait: unknown reason ${reason}`)
  const bound = ALLOWED.includes(reason) ? maxMs : Math.min(Math.max(0, maxMs), MAX_MS)
  const prev = ctx.wait?.reason === reason ? ctx.wait : ctx.waitPrev?.reason === reason ? ctx.waitPrev : null
  const since = prev ? prev.since : now
  ctx.wait = { reason, since, until: since + bound }
  return ctx.wait
}

function idle(ctx, reason, maxMs, source) {
  wait(ctx, reason, maxMs)
  return { action: 'idle', sprint: false, source }
}

module.exports = { REASONS, ALLOWED, MAX_MS, DEFAULT_MS, begin, clear, wait, idle }
