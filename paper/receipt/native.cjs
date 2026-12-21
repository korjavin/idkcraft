'use strict'

// Run only from the root of a fresh disposable local Paper server.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')
const mf = require('../../bot/node_modules/mineflayer')
assert.equal(process.argv[2], '--disposable-receipt-rig')
assert.ok(fs.lstatSync('console').isFIFO())
const props = fs.readFileSync('server.properties', 'utf8')
const host = /^server-ip=(.+)$/m.exec(props)?.[1]
assert.equal(host, [127, 0, 0, 1].join('.'))
const port = Number(/^server-port=(\d+)$/m.exec(props)?.[1])
assert.ok(port >= 1024 && port <= 65535)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const cmd = line => fs.appendFileSync('console', line + '\n')

async function join(username) {
  const b = mf.createBot({ username, host, port, version: '26.1', auth: 'offline' })
  await once(b, 'spawn')
  return b
}

async function main() {
  const a = await join('Courier')
  const b = await join('Receiver')
  const c = await join('Observer')
  const receipts = []
  a.on('messagestr', m => { if (m.startsWith('idkreceipt ')) receipts.push(m) })
  async function marker(n, phase) {
    for (let i = 0; i < 100; i++) {
      if (receipts.includes('idkreceipt ' + n + ' ' + phase)) return
      await wait(10)
    }
    assert.fail('missing ' + phase)
  }
  cmd('tp Courier 0 71 0\ntp Receiver 0 71 1')
  await wait(600)
  const cancelled = randomBytes(16).toString('hex')
  const replacement = randomBytes(16).toString('hex')
  a.chat('/idkdrop ' + cancelled + ' ' + b.entity.id + ' stone 5')
  await marker(cancelled, 'ready')
  a.chat('/idkdrop ' + cancelled + ' cancel')
  a.chat('/idkdrop ' + replacement + ' ' + b.entity.id + ' stone 5')
  a.chat('/idkdrop ' + cancelled + ' cancel')
  await marker(replacement, 'ready')
  a.chat('/idkdrop ' + replacement + ' cancel')
  console.log('cancel and immediate replacement passed')
  for (const [mode, expected] of Object.entries({
    normal: 5, singles: 3, wrong: 0, partial: 2, concurrent: 5, timeout: 0, wrongItem: null, unsealed: null
  })) {
    const n = randomBytes(16).toString('hex')
    cmd('kill @e[type=item]\nclear Courier\nclear Receiver\nclear Observer\ntp Courier 0 71 0 0 45\ntp Receiver 0 71 1\ntp Observer 5 71 0\ngive Courier stone 5')
    if (mode === 'partial') cmd('give Receiver stone 2302')
    if (mode === 'wrong') cmd('tp Receiver 4 71 1\ntp Observer 0 71 1')
    if (mode === 'timeout') cmd('tp Receiver 4 71 1')
    if (mode === 'concurrent') cmd('tp Observer 0 71 0\ngive Observer stone 8')
    await wait(600)
    await a.look(Math.PI, -0.75, true)
    const count = mode === 'singles' ? 3 : 5
    a.chat('/idkdrop ' + n + ' ' + b.entity.id + ' ' + (mode === 'wrongItem' ? 'dirt' : 'stone') + ' ' + count)
    await marker(n, 'ready')
    if (mode === 'concurrent') {
      await c.look(Math.PI, -0.75, true)
      await c.clickWindow(c.inventory.items()[0].slot, 1, 4)
    }
    const slot = a.inventory.items()[0].slot
    if (mode === 'singles') {
      for (let i = 0; i < count; i++) await a.clickWindow(slot, 0, 4)
    } else await a.clickWindow(slot, 1, 4)
    if (mode !== 'unsealed' && mode !== 'wrongItem') {
      await marker(n, 'dropped')
      a.chat('/idkdrop ' + n + ' end')
    }
    await wait(250)
    cmd('tp Courier -4 71 0')
    if (mode === 'concurrent') cmd('tp Observer -4 71 1')
    await wait(400)
    if (mode !== 'timeout') cmd('execute at @e[type=item,limit=1] run tp ' + (mode === 'wrong' ? 'Observer' : 'Receiver') + ' ~ ~ ~')
    await wait(4900)
    const got = receipts.filter(s => s.includes(n) && !/ (ready|dropped)$/.test(s))
    assert.deepEqual(got, expected === null ? [] : ['idkreceipt ' + n + ' ' + count + ' ' + expected], mode)
    const stone = player => player.inventory.items().filter(i => i.name === 'stone').reduce((s, i) => s + i.count, 0)
    assert.equal(stone(a), 5 - count, mode + ' courier')
    const received = { concurrent: 13, partial: 2304, wrong: 0, timeout: 0 }[mode] ?? count
    assert.equal(stone(b), received, mode + ' receiver')
    assert.equal(stone(c), mode === 'wrong' ? 5 : 0, mode + ' observer')
    console.log(mode, 'passed')
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
setTimeout(() => process.exit(2), 65000)
