'use strict'

// h0lo.10: saved-world replay tool and its privacy sanitizer.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { rebase, check } = require('../tools/world-replay')

const DIR = path.join(__dirname, 'fixtures', 'world-replay')
const TOOL = path.join(__dirname, '..', 'tools', 'world-replay.js')
const FIXTURE = path.join(DIR, 'synthetic-flat.json')

test('world-replay: the synthetic slice prints one verdict line and exits 0', () => {
  const out = execFileSync(process.execPath, [TOOL, FIXTURE, '--minutes', '2'], { encoding: 'utf8' }).trim().split('\n')
  assert.equal(out.length, 1)
  const m = /^world-replay slice=synthetic-flat\.json verdict=(standing|moving) idle=\{.*\} rounds=\d+ choices=\{.*\} placed=(\d+) castle=true secs=120$/.exec(out[0])
  assert.ok(m, out[0])
  assert.equal(m[1], 'moving')
  assert.ok(+m[2] > 0, 'the flat synthetic site builds')
})

test('world-replay sanitizer: rebases coordinates and names, then passes', () => {
  const raw = { castle: { site: { x: 123456, y: 70, z: -98765 }, by: 'RealBot' }, blocked: { '123460,70,-98760': 1 }, owner: 'RealOwner' }
  const s = { rebased: true, memory: rebase(raw, 123456, -98765, { RealBot: 'BuilderA', RealOwner: 'Alex' }) }
  assert.deepEqual(s.memory, { castle: { site: { x: 0, y: 70, z: 0 }, by: 'BuilderA' }, blocked: { '4,70,5': 1 }, owner: 'Alex' })
  assert.deepEqual(check(s, ['RealBot', 'RealOwner']), [])
})

test('world-replay sanitizer: rejects an unrebased coordinate, host, IP or name', () => {
  assert.ok(check({ rebased: true, memory: { home: { x: 5000, z: 3 } } }).some(r => /absolute coordinate 5000/.test(r)))
  assert.ok(check({ rebased: true, blocks: { '-2048,64,7': 'stone' } }).some(r => /absolute coordinate/.test(r)))
  assert.ok(check({ rebased: true, memory: { note: 'mc.example.org' } }).some(r => /hostname/.test(r)))
  assert.ok(check({ rebased: true, memory: { note: 'play.example.xyz' } }).some(r => /hostname/.test(r)))
  assert.ok(check({ rebased: true, memory: { note: '10.0.0.1' } }).some(r => /IP/.test(r)))
  assert.ok(check({ rebased: true, memory: { note: 'fe80::1' } }).some(r => /IP/.test(r)))
  assert.ok(check({ rebased: true, memory: { foodScope: 'level:w|spawn:5000,64,5000' } }).some(r => /world identity/.test(r)))
  assert.equal(rebase({ foodScope: 'level:w|spawn:5000,64,5000' }, 0, 0, {}).foodScope, 'replay-world')
  assert.ok(check({ rebased: true, memory: { by: 'RealBot' } }, ['RealBot']).some(r => /player name/.test(r)))
  assert.ok(check({ memory: {} }).some(r => /not marked rebased/.test(r)))
})

// Privacy guard: every committed slice must pass the sanitizer.
test('world-replay: committed fixtures are sanitized', () => {
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json'))
  assert.ok(files.length > 0)
  for (const f of files) assert.deepEqual(check(JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))), [], f)
})
