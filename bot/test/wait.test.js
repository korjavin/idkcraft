'use strict'

// h0lo.3: the wait contract and the raw-idle ratchet.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const waits = require('../src/wait')

test('wait: same reason keeps since across ticks, a new reason or a bare tick resets it', () => {
  const ctx = {}
  waits.begin(ctx)
  waits.wait(ctx, 'fleet-prep-wait', 5000, 1000)
  waits.begin(ctx)
  assert.deepEqual(waits.wait(ctx, 'fleet-prep-wait', 5000, 3000), { reason: 'fleet-prep-wait', since: 1000, until: 6000 })
  waits.begin(ctx)
  assert.equal(waits.wait(ctx, 'quarry-return-owed', 5000, 4000).since, 4000)
  waits.begin(ctx) // a tick without a wait
  assert.equal(ctx.wait, null)
  waits.begin(ctx)
  assert.equal(waits.wait(ctx, 'quarry-return-owed', 5000, 9000).since, 9000)
})

test('wait: maxMs is capped at 30 s except the allowed class; unknown reasons throw', () => {
  assert.equal(waits.wait({}, 'quarry-return-owed', 45_000, 0).until, 30_000)
  assert.equal(waits.wait({}, 'sleep', 600_000, 0).until, 600_000)
  assert.throws(() => waits.wait({}, 'whatever', 1000))
  assert.deepEqual(waits.idle({}, 'jev-work-pending', 1000, 'jev-work-pending'), { action: 'idle', sprint: false, source: 'jev-work-pending' })
})

// Raw idle literals may only go down; new waits go through wait.idle().
const RAW_IDLE = { 'index.js': 14, 'brain.js': 3, 'behaviours/recover.js': 1 }

test('guard: no new raw idle literal outside wait.js', () => {
  const root = path.join(__dirname, '../src')
  const files = fs.readdirSync(root, { recursive: true }).filter(f => f.endsWith('.js') && f !== 'wait.js')
  for (const f of files) {
    const n = (fs.readFileSync(path.join(root, f), 'utf8').match(/action: 'idle'/g) || []).length
    assert.ok(n <= (RAW_IDLE[f.split(path.sep).join('/')] || 0), `${f}: ${n} raw action: 'idle' literals; declare the wait with wait.idle()`)
  }
})
