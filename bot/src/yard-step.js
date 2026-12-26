'use strict'

// A missing underground stair can disconnect a dry return to the yard.
// Require the whole walk to grade before adding one cobble tread.
const { terrain: T } = require('./temporary-egress')
const castle = require('./castle')
const { fullBlock } = require('./block-shape')
const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const below = p => T.shift(p, 0, -1)
const clear = (bot, p) => T.at(bot, p)?.name === 'air' && !T.routeOccupied(bot, p)
const stone = (bot, p) => {
  const b = T.at(bot, p)
  return T.solid(b) && fullBlock(b)
}
const stand = (bot, p) => !!T.stance(bot, p) && fullBlock(T.at(bot, below(p)))
const search = (bot, p, ignore) => T.routes(bot, p, 18, ignore, [0, 1, -1], { stand, limit: 256 })

function route(map, end) {
  const path = []
  for (let p = end; p; p = map.get(T.key(p)).parent) path.push(p)
  return path.reverse()
}

function valid(bot, plan) {
  const { path, gap, ref, project } = plan
  return stone(bot, ref) && clear(bot, gap) && !T.occupied(bot, gap) &&
    path.every((p, i) => (T.same(below(p), gap) || stand(bot, p)) &&
      clear(bot, p) && clear(bot, T.shift(p, 0, 1)) && (i === 0 || T.stepClear(bot, path[i - 1], p))) &&
    castle.onSite(project, gap, 0, 8)
}

function plan(bot, ctx, feet) {
  const project = ctx.castle
  const grade = project?.site?.y
  if (process.env.BOT_BODY !== 'baritone' || !project?.fleetProject || project.phase !== 'complete' ||
      !castle.shelvable(project) || !['overworld', 'minecraft:overworld'].includes(bot.game?.dimension) || !bot.entity.onGround || !bot.placeBlock ||
      !castle.onSite(project, feet, 0, 7) || feet.y >= grade - 2 ||
      !bot.inventory?.items().some(i => i.name === 'cobblestone')) return
  const pocket = search(bot, feet)
  if (pocket.size > 32 || [...pocket.values()].some(({ p }) => p.y >= grade)) return
  for (const { p } of pocket.values()) for (const [dx, dz] of directions) {
    const step = T.shift(p, dx, -1, dz)
    const gap = below(step)
    const ref = T.shift(p, 0, -2)
    if (gap.y > grade - 4 || !stone(bot, ref) || !clear(bot, gap) || !clear(bot, step) ||
        !clear(bot, T.shift(step, 0, 1)) || !T.stepClear(bot, p, step)) continue
    const far = T.shift(step, dx, -1, dz)
    if (!stand(bot, far) || pocket.has(T.key(far)) || !T.stepClear(bot, step, far)) continue
    const outside = search(bot, far, gap)
    const exit = [...outside.values()].find(({ p }) => p.y === grade && castle.onSite(project, p, 0))
    if (!exit) continue
    const path = [...route(pocket, p), step, ...route(outside, exit.p)]
    const result = { path, gap, ref, project, dim: bot.game.dimension }
    if (valid(bot, result)) return result
  }
}

function tick(bot, ctx, ep, now, live, finish) {
  const s = ep.stair
  if (s.busy) return true
  const here = T.feet(bot)
  const { gap, path, ref } = s
  const placed = T.at(bot, gap)?.name === 'cobblestone'
  const i = path.findIndex(p => T.same(p, here))
  const active = () => live() && ctx.castle === s.project && bot.game.dimension === s.dim && !ctx.paused && !ctx.lead
  if (!active() || now - ep.start > 60000) return finish('interrupted')
  if (!bot.entity.onGround) return true
  // The centre crosses a descending edge while the back of the hitbox
  // is still grounded on the previous stair. Wait for the landing.
  if (i < 0 && path.some(p => T.same(p, below(here)))) {
    s.edgeSince ??= now
    if (now - s.edgeSince < 2500) return true
  }
  s.edgeSince = null
  if (i < 0 || (!placed && (s.attempted || !valid(bot, s)))) return finish('changed')
  if (placed && s.attempted && !s.confirmed) {
    s.confirmed = true
    console.log(`enclosed yard step confirmed=${T.key(gap)}`)
  }
  const next = path[i + 1]
  if (!next) return finish('out')
  if (!placed && T.same(below(next), gap)) {
    T.clearWalk(bot, ctx)
    const item = bot.inventory.items().find(i => i.name === 'cobblestone')
    if (!item) return finish('no-stock')
    s.attempted = s.busy = true
    console.log(`enclosed yard step try=${T.key(gap)} exit=${T.key(path.at(-1))}`)
    const canPlace = () => active() && T.same(T.feet(bot), here) && bot.entity.onGround &&
      bot.heldItem?.name === item.name && valid(bot, s)
    void (async () => {
      await bot.equip(item, 'hand')
      if (canPlace()) await bot.placeBlock(T.at(bot, ref), gap.minus(ref), { canPlace })
    })().catch(() => {}).finally(() => { s.busy = false })
    return true
  }
  if (!stand(bot, next) || !T.stepClear(bot, here, next) || T.routeOccupied(bot, next)) return finish('blocked')
  return T.waypoint(bot, ctx, s, next, now, 'yard-step') || finish('stalled')
}

module.exports = { plan, tick }
