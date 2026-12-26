'use strict'

// The compose swarm shares bot-memory. Chat invites a helper, but only the
// current main's matching, live manifest authorizes destructive work.
const Vec3 = require('vec3')
const fs = require('node:fs')
const path = require('node:path')
const { fileFor, safeName } = require('./memory-location')
const { swarmTile } = require('./behaviours/flat')
const fleet = require('./fleet-castle')

const timeout = 30000
// g7kc: a strip that ends short is dug again before it is given up, and a
// member whose body another behaviour holds (fight, flee, a death walk-back)
// keeps its strip this long without a demolish tick.
const RETRIES = 2, PAUSE_MS = 180000
function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function write(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value))
  fs.renameSync(file + '.tmp', file)
}

// gq49: the V2 fleet (BOT_FLEET, BOT_SWARM_I=-1) splits one order into
// strips over its online members in roster order; names[0] leads and relays.
function fleetTile(names, self) {
  const i = names.indexOf(self)
  return i < 0 || names.length < 2 ? null : { i, n: names.length, main: names[0], names }
}

// The first member in the tab list leads (every member agrees on that) and
// gives every online member a strip: a far one walks over (g7kc travel), one
// that never arrives drops out and the leader digs its strip (yurx).
function tileFor(bot) {
  if (fleet.role(bot) !== 'member') return swarmTile()
  return fleetTile(fleet.roster().filter(n => n === bot.username || bot.players?.[n]), bot.username)
}

function start(bot, ctx, site, tile = tileFor(bot)) {
  const { start } = require('./behaviours/demolish')
  if (!tile) return start(bot, site)
  const { i, n, names } = tile
  const width = site.radius * 2 + 1
  const size = Math.min(n, width)
  if (i >= size) return null
  const main = tile.main || (i ? process.env.BOT_PEER_USERNAME : bot.username)
  const base = path.join(path.dirname(fileFor(process.env, main)), '.demolish-' + safeName(main))
  const edge = k => site.minX + Math.ceil(k * width / size)
  const strip = k => Object.freeze({ ...site, minX: edge(k), maxX: edge(k + 1) - 1 })
  const job = start(bot, strip(i))
  job.nextPickup += i * 4000 // stagger the first descent and storage visits
  const line = ['swarm demolish', site.id, site.cx, site.minY, site.cz, site.radius, site.dimension, site.maxY, n, ...(names ? [names.join(',')] : [])].join(' ')
  job.team = { current, stop, acquire, base, i, size, site, line, main, fleet: !!names, since: Date.now(), phase: -1,
    strip, dropped: new Set(), taken: new Set(), todo: [], ended: new Map(),
    chests: () => Array.from({ length: size }, (_, k) => read(base + '.' + k)?.progress?.chests || []).flat() }
  if (!i) {
    fs.mkdirSync(path.dirname(base), { recursive: true })
    publish(job)
    bot.chat(line)
  }
  return job
}

function publish(job) {
  const { base, line, phase, i } = job.team
  job.team.ran = Date.now()
  write(base + '.' + i, { line, phase, at: Date.now(), result: job.result, taken: [...job.team.taken], ended: [...job.team.ended.keys()],
    progress: { removed: job.removed, deposited: job.deposited, chests: job.chests } })
}

// Every tick, demolish dispatched or not: a paused member is not a silent one.
function heartbeat(job) {
  const team = job?.team
  if (!team || Date.now() - (team.ran || 0) > PAUSE_MS) return
  const { ran } = team
  try { publish(job) } catch { /* the next demolish tick publishes */ }
  team.ran = ran
}

// prepare: a fleet member's work-mode switch, run only once a live relay is adopted.
function accept(bot, ctx, username, line, prepare) {
  if (typeof line !== 'string') return
  const team = ctx.demolish?.team
  if (team?.i && username === team.main && line === 'swarm halt ' + ctx.demolish.area.id) {
    require('./behaviours/demolish').cancel(bot, ctx)
    if (!team.fleet) ctx.paused = true
    return
  }
  if (!line.startsWith('swarm demolish ')) return
  const [, , id, x, y, z, r, , , , names] = line.split(' ')
  const tile = names ? fleetTile(names.split(','), bot.username) : swarmTile()
  if (!tile?.i || username !== (tile.main || process.env.BOT_PEER_USERNAME)) return
  const area = require('./demolition').createJob(bot, { x: +x, y: +y, z: +z }, +r)
  if (!area || ctx.lastDemolition === id || !bot.inventory || !bot.entity) return
  const job = start(bot, ctx, Object.freeze({ ...area, id }), tile)
  if (!job || job.team.line !== line) return
  const leader = read(job.team.base + '.0')
  if (!live(leader, job) || leader.phase !== -1) return
  if (job.team.fleet) prepare?.()
  require('./behaviours/demolish').cancel(bot, ctx)
  ctx.lastDemolition = id
  ctx.demolish = job
  ctx.flat = null
  ctx.paused = false
  ctx.unseenTicks = 0
  ctx.resumeWork = false
  bot.pathfinder.setGoal(null)
}

function live(entry, job) {
  return entry?.line === job.team.line && Date.now() - entry.at < timeout
}

// A helper whose strip the leader took is revoked mid-interaction too.
function current(job) {
  if (!job.team) return true
  const leader = read(job.team.base + '.0')
  return live(leader, job) && !(job.team.i && leader.taken?.includes(job.team.i))
}

function stop(job, bot) {
  if (!job.team) return
  const { base, i, line } = job.team
  if (read(base + '.' + i)?.line === line) {
    try { fs.unlinkSync(base + '.' + i) } catch { /* heartbeat expires */ }
    if (!i && bot) {
      try { bot.chat('swarm halt ' + job.area.id) } catch { /* manifest also revokes the job */ }
    }
  }
}

// Hold across await, including the final empty-window check through dig.
// Never steal an abandoned lock; a crash must fail closed.
function acquire(job) {
  if (!job.team || job.lock) return true
  const lock = job.team.base + '.lock'
  try { fs.mkdirSync(lock) } catch (e) {
    if (e.code !== 'EEXIST') throw e
    job.waiting ??= Date.now()
    if (Date.now() - job.waiting > timeout) throw new Error('storage busy')
    return false
  }
  job.waiting = null
  job.lock = lock
  return true
}

function summary(entries, reason) {
  const results = entries.map(e => e?.result || e?.progress).filter(Boolean)
  const failed = results.find(r => r.reason && r.reason !== 'done') // progress alone: a dropped helper
  return {
    reason: reason || (failed ? 'incomplete-' + failed.reason : 'done'),
    blocker: failed?.blocker && new Vec3(failed.blocker.x, failed.blocker.y, failed.blocker.z),
    removed: results.reduce((n, r) => n + r.removed, 0),
    deposited: results.reduce((n, r) => n + r.deposited, 0),
    left: results.reduce((n, r) => n + (r.left || 0), 0),
    chests: [...new Set(results.flatMap(r => r.chests))],
  }
}

const good = result => ['done', 'partial'].includes(result?.reason)

async function tick(bot, ctx, run) {
  const job = ctx.demolish
  if (!job.team) return run(bot, ctx)
  const team = job.team
  const { base, i, size } = team
  const quit = reason => {
    if (i) console.log(`demolish strip=${i} quit=${reason}`)
    require('./behaviours/demolish').cancel(bot, ctx)
    if (!i) require('./behaviours/demolish').report(bot, { ...job, reason })
    else if (!team.fleet) ctx.paused = true // a fleet member goes back to its own work
  }
  try {
    const leader = read(base + '.0')
    if (!live(leader, job)) return quit('incomplete-relay')
    if (i && leader.taken?.includes(i)) return quit('incomplete-taken') // the leader digs this strip now
    if (i && leader.ended?.includes(i)) return quit('released') // 4fup: the leader holds its result; back to work
    if (team.phase !== leader.phase) {
      team.phase = leader.phase
      job.result = null
      job.sweep = false
    }
    publish(job)
    if (!i) {
      const entries = Array.from({ length: size }, (_, k) => read(base + '.' + k))
      // yurx: a helper silent past the grace (fight, night, never came)
      // drops out; its strip is the leader's after its own, nobody halts.
      const stale = entries.flatMap((e, k) => k && !live(e, job) ? [k] : [])
      if (stale.length && Date.now() - team.since < timeout && team.phase === -1) return
      for (const k of stale) team.dropped.add(k)
      if (team.phase === -1) {
        team.phase = 0
        publish(job)
      }
      // 4fup: a helper whose strip ended is released (no idling under
      // demolish); a failed strip becomes the leader's like a dropped one.
      // Only progress of a failed strip counts: the leader finishes it.
      for (const [k, e] of entries.entries()) {
        if (!k || team.phase !== 0 || team.ended.has(k) || !live(e, job) || e.phase !== 0 || !e.result) continue
        const { removed, deposited, chests } = e.result
        // A helper can exhaust its retries while a chest is still in use.
        // Recheck its strip with the leader's own routes and inventory.
        // Keep permanent blockers in the summary, never retry through them.
        const settled = good(e.result) && (e.result.reason === 'done' || e.result.blocker)
        team.ended.set(k, settled ? e.result : { removed, deposited, chests })
        if (!settled) team.dropped.add(k)
        publish(job)
      }
      const k = [...team.dropped].find(k => !team.taken.has(k) && !good(team.ended.get(k)))
      const ok = good(job.result)
      if (k && team.phase === 0) {
        team.todo.push(k)
        team.taken.add(k)
      }
      // The leader works its strips one by one: taken ones in phase 0, all of
      // its own again in the pickup pass.
      if (team.todo.length && ok && ctx.demolish === job) {
        Object.assign(job, { area: team.strip(team.todo.shift()), result: null, sweep: false, queue: [], next: 0 })
        publish(job)
        return // entries[0] still holds the finished strip's result
      }
      // Phase 1 is only the pickup pass: a helper lost there leaves no strip.
      const settled = (e, k) => (k && good(team.ended.get(k))) ||
        (team.dropped.has(k) && (team.taken.has(k) || team.phase === 1 || (job.result && !ok))) ||
        (e?.phase === team.phase && e.result)
      if (entries.every(settled)) {
        const result = summary(entries.map((e, k) => k && team.ended.has(k) ? { line: team.line, result: team.ended.get(k) } : e)
          .filter(e => e?.line === team.line))
        if (team.phase === 1 || result.reason !== 'done') {
          stop(job)
          return result
        }
        // Repeat the scan and pickup pass after all strips have stopped
        // digging. Drops can travel across a seam into a finished strip.
        team.phase = 1
        team.todo = Array.from({ length: size - 1 }, (_, k) => k + 1) // released helpers left their pickup to the leader
        Object.assign(job, { area: team.strip(0), result: null, sweep: false, queue: [], next: 0 })
        publish(job)
      }
    }
    if (team.phase >= 0 && !job.result) {
      const result = await run(bot, ctx)
      if (ctx.demolish === job && result) {
        console.log(`demolish strip=${i} result=${result.reason} removed=${result.removed} left=${result.left || 0}`)
        const barriersOnly = result.reason === 'partial' && job.skip.size && [...job.skip].every(k => job.why.get(k) === 'barrier')
        if (result.reason !== 'done' && !barriersOnly && (job.retries || 0) < RETRIES && current(job)) {
          // g7kc: dig the strip again (skipped blocks, own scaffold, a lost
          // walk) before it counts: a short strip is released or taken.
          job.retries = (job.retries || 0) + 1
          Object.assign(job, { sweep: false, queue: [], next: 0, blocker: null, deadline: null, travelBest: null })
          job.skip.clear()
          job.later.clear()
          return
        }
        job.result = result
        publish(job)
      }
    }
  } catch {
    if (ctx.demolish === job) quit('incomplete-coordination')
  } finally {
    if (job.lock) {
      fs.rmdirSync(job.lock)
      job.lock = null
    }
  }
}

module.exports = { start, accept, tick, current, stop, acquire, tileFor, heartbeat }
