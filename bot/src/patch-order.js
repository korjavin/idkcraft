'use strict'

const ground = require('./behaviours/tidy-ground')

// Preserve the survey's actual Vec3 instances (cover and safety map keys).
// A crew pass owns whole columns. One worker then rechecks the entire site,
// including any columns missed by a disconnected or out-of-dirt teammate.
function start(bot, ctx, area, jobs, crew) {
  const known = new Map(), seen = new Set()
  let placed = 0, filled = 0, passes = 0, failure
  const queue = []
  function enqueue(list, takeover = false) {
    for (const job of list) {
      job.targets = job.targets.filter(p => {
        const key = String(p)
        if (!takeover && known.has(key)) return false
        known.set(key, p)
        return !crew || crew.owns(p)
      })
      if (job.targets.length) queue.push(job)
    }
  }
  function finish() {
    ctx.patch = null
    ctx.paused = true
    ctx.work = false
  }
  function report() {
    finish()
    const same = bot.game.dimension === area.dimension
    let remaining = 0
    if (same) {
      for (const p of known.values()) if (bot.blockAt(p)?.name !== 'dirt') remaining++
    } else remaining = known.size - placed - filled
    const reason = !same ? 'dimension changed' : remaining ? failure || 'partial' : 'done'
    bot.chat(`patch ${reason}: ${placed} dirt placed, ${remaining} blocks remaining${filled ? `, ${filled} already filled` : ''}`)
  }
  function check(takeover) {
    if (bot.game.dimension !== area.dimension) return report()
    const fresh = ground.jobs(bot, ctx, area)
    enqueue(fresh, takeover)
    if (!queue.length || ++passes > 3) return report()
    next()
  }
  function wait() {
    const results = crew.poll()
    if (results === null) return
    if (!results) return finish()
    crew = null
    placed = results.reduce((n, r) => n + r.placed, 0)
    filled = results.reduce((n, r) => n + r.filled, 0)
    check(true)
  }
  function next(prev, reason) {
    if (prev) {
      placed += prev.placed
      filled += prev.filled
      if (reason !== 'done') failure ??= prev.skipped || reason
      if (reason === 'out of dirt' || reason === 'dimension changed') queue.length = 0
    }
    if (queue.length) {
      const job = queue.shift()
      job.patchOrder = true
      job.tidy = next
      job.seen = seen
      job.crew = crew
      job.queuedDirt = queue.reduce((n, j) => n + j.targets.length, 0)
      ctx.patch = job
    } else if (crew) {
      crew.finish({ placed, filled })
      ctx.patch = { area, crew, wait, targets: [], placed }
    } else if (reason === 'out of dirt' || reason === 'dimension changed') report()
    else check(false)
  }
  enqueue(jobs)
  next()
}

module.exports = { start }
