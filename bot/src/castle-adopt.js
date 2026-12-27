'use strict'

const Vec3 = require('vec3')
const blueprint = require('./castle')

const structural = new Set(['stone', 'planks', 'frame', 'stairs'])
const versions = new Set(Array.from({ length: blueprint.MAX_SCALE_PCT + 1 },
  (_, pct) => blueprint.scaledVersion(blueprint.BLUEPRINT_VERSION, pct)))

// Check both doorposts and all four tower corners, allowing one loss. Use the
// unrotated plan because scaled walls round independently of the yard.
function landmarks(bp) {
  const stone = bp.PLAN.filter(c => c.kind === 'stone' && c.dz >= bp.DOOR.dz)
  const xs = stone.map(c => c.dx)
  const zs = stone.map(c => c.dz)
  const columns = new Set()
  for (const x of [Math.min(...xs), Math.max(...xs)]) {
    for (const z of [Math.min(...zs), Math.max(...zs)]) columns.add(`${x},${z}`)
  }
  for (const side of [-1, 1]) columns.add(`${bp.DOOR.dx + side},${bp.DOOR.dz}`)
  return columns
}

function matchCastle(bot, { site, rot, blueprintVersion }) {
  let total = 0
  let matched = 0
  const result = reason => ({ ok: reason === 'ok', reason, matched, total })
  if (!versions.has(blueprintVersion) || ![0, 1, 2, 3].includes(rot) ||
      ![site?.x, site?.y, site?.z].every(Number.isSafeInteger)) return result('unsupported')

  const bp = blueprint.blueprintOf(blueprintVersion)
  const pending = landmarks(bp)
  const { cells } = blueprint.absPlan(site, rot, blueprintVersion)
  for (const c of cells) if (structural.has(c.kind)) total++
  for (const c of cells) {
    if (!structural.has(c.kind)) continue
    try {
      const block = bot.blockAt(new Vec3(c.x, c.y, c.z))
      if (typeof block?.name !== 'string') return result('unloaded')
      if (!blueprint.matches(c.kind, block.name)) continue
      if (c.kind === 'stairs' && c.face) {
        const props = block.getProperties?.()
        if (!props?.facing || !props.half) return result('unloaded')
        if (props.facing !== blueprint.faceName(c.face) || props.half !== 'bottom') continue
      }
    } catch (_) { return result('unloaded') }
    matched++
    if (pending.size && c.kind === 'stone') {
      const { dx, dz } = bp.PLAN[c.idx]
      pending.delete(`${dx},${dz}`)
    }
  }
  if (pending.size > 1) return result('landmarks')
  return result(matched * 20 >= total * 19 ? 'ok' : 'mismatch')
}

// Mirror buildScaledBlueprint's rounded extents without constructing its plan.
// Each anchor fixes the ground level and one point in the rotated footprint.
for (const v of versions) {
  const old = Math.floor(v / 1000) * 1000 + blueprint.BLUEPRINT_VERSION
  if (blueprint.hallVersion(old) === v) versions.add(old)
}
const gothic = require('./castle-gothic')
versions.add(gothic.VERSION)
const shapes = Array.from(versions, blueprintVersion => {
  const pct = Math.floor(blueprintVersion / 1000)
  const scale = i => Math.round(i * (1 + pct / 100))
  const inset = blueprintVersion === gothic.VERSION || blueprint.hallVersion(pct * 1000 + blueprint.BLUEPRINT_VERSION) === blueprintVersion ? scale(3) - 3 : 0
  return {
    inset, end: inset ? scale(28) + 2 : scale(31) - 1, back: inset ? scale(24) + 2 : scale(27) - 1,
    pct, blueprintVersion, w: scale(31), d: scale(27),
    door: [scale(15), scale(7)], chest: [scale(19) - 1, scale(20) - 2], gate: [scale(15), inset],
    left: scale(7), right: scale(24) - 1, rear: scale(20) - 1, top: scale(15) - 2,
  }
})

function anchorKind(name) {
  if (name === 'chest') return 'chest'
  if (name?.endsWith('_door')) return 'door'
  if (name?.endsWith('_fence_gate')) return 'gate'
}

function locateCastle(bot, position, hint, peer) {
  const found = discoverCastle(bot, position, hint)
  // Damage can erase every search anchor. A completed peer supplies only
  // coordinates, never proof or ownership. Recheck the entire live plan.
  if (found.ok || peer?.phase !== 'complete' || !blueprint.apronOf(peer, position)) return found
  const result = matchCastle(bot, peer)
  if (!result.ok) return result.reason === 'unloaded' ? result : found
  const { site, rot, blueprintVersion } = peer
  const pct = Math.round((blueprint.scaleOf(blueprintVersion) - 1) * 100)
  return { ...result, site: { ...site }, rot, blueprintVersion, pct }
}

function discoverCastle(bot, position, hint) {
  const failure = reason => ({ ok: false, reason, matched: 0, total: 0 })
  const point = new Vec3(position.x, position.y, position.z).floored()
  const ids = Object.values(bot.registry?.blocksByName || {}).filter(b => anchorKind(b.name)).map(b => b.id)
  const matching = ids.length ? ids : b => !!anchorKind(b?.name)
  let anchors
  try { anchors = bot.findBlocks({ point, matching, maxDistance: 48, count: 32 }) } catch (_) { return failure('unloaded') }

  const cache = new Map()
  function name(x, y, z) {
    const key = `${x},${y},${z}`
    if (!cache.has(key)) {
      let n
      try { n = bot.blockAt(new Vec3(x, y, z))?.name } catch (_) { /* unknown */ }
      cache.set(key, n)
    }
    return cache.get(key)
  }

  const candidates = new Map()
  for (const p of anchors.slice(0, 32)) {
    const kind = anchorKind(name(p.x, p.y, p.z))
    if (!kind || (kind === 'door' && anchorKind(name(p.x, p.y - 1, p.z)) === 'door')) continue
    for (const [rot, [cos, sin]] of [[1, 0], [0, 1], [-1, 0], [0, -1]].entries()) {
      for (const s of shapes) {
        const [ax, az] = s[kind]
        const x = p.x - ax * cos + az * sin
        const z = p.z - ax * sin - az * cos
        const at = (u, v, h) => name(x + u * cos - v * sin, p.y + h, z + u * sin + v * cos)
        let score = 0
        for (const u of [s.left, s.right]) for (const v of [s.left, s.rear]) {
          if (blueprint.isStone(at(u, v, 2))) score++
          if (blueprint.isStone(at(u, v, s.top))) score++
        }
        if (score < 4) continue
        for (const k of ['door', 'chest', 'gate']) if (anchorKind(at(...s[k], 0)) === k) score += 3
        const { inset: i, end, back } = s
        for (const [u, v] of [[i, i], [i, back], [end, i], [end, back],
          [i, i + 3], [end, i + 3], [i + 3, i], [i + 3, back]]) {
          if (at(u, v, 0)?.endsWith('_fence')) score++
        }
        const site = { x: x - (rot === 1 ? s.d - 1 : rot === 2 ? s.w - 1 : 0), y: p.y,
          z: z - (rot === 2 ? s.d - 1 : rot === 3 ? s.w - 1 : 0) }
        const key = `${site.x},${site.y},${site.z},${rot},${s.blueprintVersion}`
        const distance = Math.hypot(p.x - point.x, p.y - point.y, p.z - point.z)
        if (!candidates.has(key) || distance < candidates.get(key).distance) {
          candidates.set(key, { site, rot, pct: s.pct, blueprintVersion: s.blueprintVersion, score, distance, anchor: p })
        }
      }
    }
  }

  // Nearby scales can round to identical landmarks. Compare the best few
  // against the full plan, using the requested size only to break ties.
  const ranked = [...candidates.values()].sort((a, b) => b.score - a.score || a.distance - b.distance ||
    Number(b.pct === hint) - Number(a.pct === hint) || (a.pct % 10) - (b.pct % 10) || a.pct - b.pct)
  // Reserve one probe for each of the three closest plausible anchors.
  // Keep the remaining budget for the strongest geometry across the scan,
  // so nearby unrelated chests cannot consume all eight full-plan checks.
  const nearest = [...ranked].sort((a, b) => a.distance - b.distance)
  const anchorsSeen = new Set()
  const probes = new Set()
  for (const c of nearest) {
    if (anchorsSeen.has(c.anchor)) continue
    anchorsSeen.add(c.anchor)
    probes.add(c)
    if (probes.size === 3) break
  }
  for (const c of ranked) {
    probes.add(c)
    if (probes.size === 8) break
  }
  let best
  let unloaded = false
  for (const c of nearest) {
    if (!probes.has(c)) continue
    if (best?.ok && c.distance > best.distance) break
    const result = matchCastle(bot, c)
    if (result.reason === 'unloaded') { unloaded = true; continue }
    if (!best || (result.ok && !best.ok) || (result.ok === best.ok && result.matched * best.total > best.matched * result.total)) {
      best = { site: c.site, rot: c.rot, pct: c.pct, blueprintVersion: c.blueprintVersion, distance: c.distance, ...result }
    }
    if (best.ok && best.matched === best.total) break
  }
  if (best?.ok) return best
  if (unloaded) return failure('unloaded')
  return best ? { ...best, reason: 'mismatch' } : failure('not-found')
}

module.exports = { matchCastle, locateCastle }
