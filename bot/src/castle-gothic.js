'use strict'

// A separate, opt-in design for the 93 x 81 envelope. Coordinates are local
// to the same unrotated keep as the original 200% plan. Looking in from the
// bridge (+z), the left side of the facade is +x.
const VERSION = 200006
const nave = (x, z) => x >= 39 && x <= 53 && z >= 24 && z <= 55
const bays = [25, 32, 39, 46, 53]

// Leave the pointed transom above the entrance open to the hall.
function gallery(x, y, z) {
  return !nave(x, z) && !(y === 5 && x >= 44 && x <= 46 && z < 24)
}

function lancet(u, y, height) {
  return y >= 0 && y < height && Math.abs(u) <= Math.min(1, height - 1 - y)
}

function facade(x, y, z) {
  if (z !== 21 && z !== 59) {
    return [2, 8, 13, 18, 23].some(h => lancet(z - 40, y - h, 3)) ? 'window' : 'stone'
  }
  const u = Math.abs(x - 46), v = Math.abs(y - 15)
  const r = Math.hypot(u, v)
  // Thirteen blocks of tracery: central oculus, eight stone spokes and a
  // separate outer ring. Stone ribs remain real wall cells during repair.
  if (r <= 6.5) {
    if (v && v < 6 && (r < 1.6 || (r >= 3 && u && u !== v && u !== v + 1))) return 'window'
    return 'stone'
  }
  if (u === 9 && [2, 12, 21].some(h => lancet(u - 9, y - h, h === 21 ? 4 : 7))) return 'window'
  if (y < 9) {
    const a = Math.abs(x - 45)
    if (a <= 3 && y <= 7 - Math.max(0, a - 1) * 2) {
      if (y > 2) return y === 5 && a === 2 ? 'stone' : 'window'
      return a === 3 || y === 2 ? 'frame' : 'stone'
    }
    if (a === 5 || (y >= 4 && a === 9 - y)) return 'frame'
  }
  return 'stone'
}

function towerWindow(u, y) {
  return Math.abs(u) === 3 && y >= 4 && y < 41 && y % 3 === 1
}

// Galleries flank the central void. The ribs hang from the attic, never
// from a temporary floor that would later strand a builder.
function pillars(y) {
  const row = []
  if (y <= 9) for (const sign of [-1, 1]) {
    const d = 5 - Math.max(0, y - 5)
    row.push({ x: 45 + sign * d, y, z: 20, kind: 'stone' })
    if (y > 5) row.push({ x: 45 + sign * (d + 1), y, z: 20, kind: 'stone' })
  }
  for (const x of [39, 53]) {
    for (const z of bays) row.push({ x, y, z, kind: 'stone' })
    // Paired pointed arcades, each two storeys high.
    for (const top of [10, 20, 24]) {
      for (const start of bays.slice(0, -1)) for (let i = 1; i < 7; i++) {
        const rise = Math.min(i, 7 - i)
        if (y <= top && y >= top - 3 + rise) row.push({ x, y, z: start + i, kind: 'stone' })
      }
    }
  }
  return row
}

function vault(lay) {
  for (const z of [25, 53]) {
    for (let y = 24; y >= 21; y--) {
      const row = []
      for (let x = 40; x <= 52; x++) {
        if (y >= 24 - Math.floor(Math.abs(x - 46) / 2)) row.push({ x, y, z, kind: 'stone' })
      }
      lay(row)
    }
  }
}

function crown(lay, x, z, high) {
  const block = (u, y, v) => ({ x: x + u, y, z: z + v, kind: 'stone' })
  // Four corner pinnacles flank the spire and cap the short towers.
  for (let y = 45; y <= 46; y++) {
    const row = []
    for (const u of [-7, 7]) for (const v of [-7, 7]) {
      row.push(block(u, y, v))
      if (y === 45) row.push(block(u - Math.sign(u), y, v), block(u, y, v - Math.sign(v)))
    }
    lay(row)
  }
  if (!high) return
  const stairs = [[-1,-1],[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0]]
  for (let y = 43; y <= 60; y++) {
    const row = []
    const [a, b] = stairs[(y - 43) % 8]
    row.push(block(a, y, b))
    if (y % 2 === 0 && y < 60) { const [u, v] = stairs[(y - 42) % 8]; row.push(block(u, y, v)) }
    row.push(block(0, y, 0))
    const core = row.splice(0)
    for (const sign of [-1, 1]) {
      for (const u of [-1, 0, 1]) {
        if (u === 0 && (y - 43) % 3 !== 0) continue
        if (y < 55) {
          if (sign > 0 || u || y > 48) row.push(block(u, y, sign * 3))
          row.push(block(sign * 3, y, u))
        }
        if (y >= 54) row.push(block(u, y, sign * 2), block(sign * 2, y, u))
      }
    }
    lay(row)
    lay(core)
  }
  for (let y = 61; y <= 62; y++) lay([block(0, y, 0)])
}

module.exports = { VERSION, nave, gallery, pillars, facade, towerWindow, vault, crown }
