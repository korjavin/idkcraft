'use strict'

const Vec3 = require('vec3')
const castle = require('../castle')
const fleet = require('../fleet-castle')
const trees = require('./tree-work')
const { stepDone, stepFailed, stepGen } = require('../step')

const RADIUS = 44
const scans = new WeakMap()

// Each shaft (including its attached arm) is one job. Rotate the assignment
// so a worker carrying out another order cannot reserve a target forever.
function ready(bot, ctx, now) {
  const st = ctx.castle
  const p = bot.entity?.position
  if (st?.phase !== 'complete' || !st.site || st.parked || castle.isLighthouse(st.blueprintVersion) ||
      !bot.game?.dimension || !p || !bot.canDigBlock || !bot.blockAt || !bot.registry?.blocksByName ||
      !bot.inventory?.items || ctx.deforest || ctx.bring || ctx.patch || ctx.demolish ||
      (ctx.flat && !ctx.flat.parked) || ctx.deforestFlight || ctx.digInFlight || ctx.placeInFlight ||
      ctx.castleBuildFlight || ctx.buildCellsInFlight || bot.currentWindow) return null
  const scan = scans.get(st) || { retry: new Map() }
  if (scan.next > now) return null
  const { w, d } = castle.siteDimensions(st.rot | 0, st.blueprintVersion)
  const center = new Vec3(st.site.x + Math.floor(w / 2), st.site.y, st.site.z + Math.floor(d / 2))
  if (Math.hypot(center.x - p.x, center.z - p.z) > 64) return null
  scans.set(st, scan)
  scan.next = now + 60000
  const names = fleet.roster()
  const slot = names.indexOf(bot.username)
  const owns = pos => slot < 0 || (Math.abs(pos.x * 3 + pos.z) + Math.floor(now / 120000)) % names.length === slot
  const tidy = require('./area-tidy').columns(bot, ctx, center, RADIUS)
  const seen = new Set()
  const first = tidy.targets.find(t => {
    if (seen.has(t.group)) return false
    seen.add(t.group)
    if (!owns(t.foot) || scan.retry.get(t.group) > now) return false
    // Rotation should not send a second climber up an occupied shaft.
    return !names.some(name => {
      const q = bot.players?.[name]?.entity?.position
      return name !== bot.username && q?.y > center.y + 2 && Math.hypot(q.x - t.foot.x, q.z - t.foot.z) <= 5
    })
  })
  if (first) {
    tidy.targets = tidy.targets.filter(t => t.group === first.group)
    scan.retry.set(first.group, now + 120000)
    return { center, tidy, scan }
  }
  const tree = trees.ready(bot, ctx, now, { center, radius: RADIUS, owns })
  return tree ? { tree } : null
}

function start(bot, ctx, { center, tidy, scan }, forest) {
  const gen = stepGen(ctx)
  const group = tidy.targets[0].group
  tidy.afterCuts = (job, supports) => {
    const left = tidy.targets.filter(t => {
      const b = bot.blockAt(t.pos)
      return !b || b.name === t.name
    }).length
    const now = Date.now()
    scan.next = now + 15000
    if (left) scan.retry.set(group, now + (job.cut ? 30000 : 180000))
    else scan.retry.delete(group)
    console.log(`castle grounds group=${group} cut=${job.cut} left=${left} supports=${supports}`)
    if (left || supports) stepFailed(ctx, 'grounds-retry', gen)
    else stepDone(ctx, gen)
  }
  require('./util').clearGoal(bot, ctx)
  ctx.deforest = forest.prepare(bot, center, RADIUS, false, tidy)
  console.log(`castle grounds start group=${group} targets=${tidy.targets.length}`)
}

module.exports = { ready, start, reset: st => scans.delete(st) }
