'use strict'

// The compose swarm shares bot-memory. Chat invites a helper, but only the
// current main's matching, live manifest authorizes destructive work.
const Vec3 = require('vec3')
const fs = require('node:fs')
const path = require('node:path')
const { fileFor, safeName } = require('./memory-location')
const { swarmTile } = require('./behaviours/flat')

const timeout = 30000
function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function write(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value))
  fs.renameSync(file + '.tmp', file)
}

function start(bot, ctx, site, tile = swarmTile()) {
  const { start } = require('./behaviours/demolish')
  if (!tile) return start(bot, site)
  const { i, n } = tile
  const width = site.radius * 2 + 1
  const size = Math.min(n, width)
  if (i >= size) return null
  const main = i ? process.env.BOT_PEER_USERNAME : bot.username
  const base = path.join(path.dirname(fileFor(process.env, main)), '.demolish-' + safeName(main))
  const edge = k => site.minX + Math.ceil(k * width / size)
  const job = start(bot, Object.freeze({ ...site, minX: edge(i), maxX: edge(i + 1) - 1 }))
  const line = ['swarm demolish', site.id, site.cx, site.minY, site.cz, site.radius, site.dimension, site.maxY, n].join(' ')
  job.team = { current, stop, acquire, base, i, size, site, line, since: Date.now(), phase: -1 }
  if (!i) {
    fs.mkdirSync(path.dirname(base), { recursive: true })
    publish(job)
    bot.chat(line)
  }
  return job
}

function publish(job) {
  const { base, line, phase, i } = job.team
  write(base + '.' + i, { line, phase, at: Date.now(), result: job.result,
    progress: { removed: job.removed, deposited: job.deposited, chests: job.chests } })
}

function accept(bot, ctx, username, line) {
  const tile = swarmTile()
  if (!tile?.i || username !== process.env.BOT_PEER_USERNAME || typeof line !== 'string') return
  if (ctx.demolish?.team && line === 'swarm halt ' + ctx.demolish.area.id) {
    require('./behaviours/demolish').cancel(bot, ctx)
    ctx.paused = true
    return
  }
  if (!line.startsWith('swarm demolish ')) return
  const [, , id, x, y, z, r] = line.split(' ')
  const area = require('./demolition').createJob(bot, { x: +x, y: +y, z: +z }, +r)
  if (!area || ctx.lastDemolition === id || !bot.inventory || !bot.entity) return
  const job = start(bot, ctx, Object.freeze({ ...area, id }), tile)
  if (!job || job.team.line !== line) return
  const leader = read(job.team.base + '.0')
  if (!live(leader, job) || leader.phase !== -1) return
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

function current(job) {
  return !job.team || live(read(job.team.base + '.0'), job)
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
  const failed = results.find(r => r.reason !== 'done')
  return {
    reason: reason || (failed ? 'incomplete-' + failed.reason : 'done'),
    blocker: failed?.blocker && new Vec3(failed.blocker.x, failed.blocker.y, failed.blocker.z),
    removed: results.reduce((n, r) => n + r.removed, 0),
    deposited: results.reduce((n, r) => n + r.deposited, 0),
    left: results.reduce((n, r) => n + (r.left || 0), 0),
    chests: [...new Set(results.flatMap(r => r.chests))],
  }
}

async function tick(bot, ctx, run) {
  const job = ctx.demolish
  if (!job.team) return run(bot, ctx)
  const team = job.team
  const { base, i, size } = team
  const quit = reason => {
    require('./behaviours/demolish').cancel(bot, ctx)
    if (i) ctx.paused = true
    else require('./behaviours/demolish').report(bot, { ...job, reason })
  }
  try {
    const leader = read(base + '.0')
    if (!live(leader, job)) return quit('incomplete-relay')
    if (team.phase !== leader.phase) {
      team.phase = leader.phase
      job.result = null
      job.sweep = false
    }
    publish(job)
    if (!i) {
      const entries = Array.from({ length: size }, (_, k) => read(base + '.' + k))
      if (entries.some(e => !live(e, job))) {
        if (Date.now() - team.since < timeout) return
        require('./behaviours/demolish').pause(bot, ctx)
        stop(job, bot)
        return summary(entries.filter(e => e?.line === team.line), 'incomplete-missing-helper')
      }
      if (team.phase === -1) {
        team.phase = 0
        publish(job)
      }
      if (entries.every(e => e.phase === team.phase && e.result)) {
        const result = summary(entries)
        if (team.phase === 1 || result.reason !== 'done') {
          stop(job)
          return result
        }
        // Repeat the scan and pickup pass after all strips have stopped
        // digging. Drops can travel across a seam into a finished strip.
        team.phase = 1
        job.result = null
        job.sweep = false
        publish(job)
      }
    }
    if (team.phase >= 0 && !job.result) {
      const result = await run(bot, ctx)
      if (ctx.demolish === job && result) {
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

module.exports = { start, accept, tick, current, stop, acquire }
