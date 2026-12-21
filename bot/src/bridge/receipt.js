'use strict'

const { randomBytes } = require('node:crypto')

function enabled () {
  return process.env.BOT_BODY === 'baritone' && process.env.BOT_DELIVERY_RECEIPTS === '1'
}

// Only the serialized inventory queue brackets a THROW batch. Register before
// dispatch so even a pickup before the last RPC reply is observed.
function observe (bot, recipientId, item, count, timeout = 6500, live = () => true) {
  if (!Number.isInteger(recipientId) || !/^[a-z0-9_]{1,80}$/.test(item) ||
      !Number.isSafeInteger(count) || count < 1 || count > 2304) throw new Error('invalid delivery')
  // The inventory queue releases after sealing, while pickup is pending.
  // Stop a replaced order before dispatching its successor on this connection.
  bot._deliveryWatch?.check()
  if (bot._deliveryWatch) throw new Error('delivery already pending')
  const nonce = randomBytes(16).toString('hex')
  const marker = 'idkreceipt ' + nonce + ' '
  const prefix = marker + count + ' '
  const ready = Promise.withResolvers()
  const dropped = Promise.withResolvers()
  let started = false
  let sealing = false
  function check () {
    try { if (live()) return } catch (_) { /* recipient left */ }
    finish(null)
  }
  let finish
  const receipt = new Promise(resolve => {
    function listen (line) {
      if (line === marker + 'ready') return ready.resolve(true)
      if (line === marker + 'dropped') return dropped.resolve(true)
      if (!sealing || typeof line !== 'string' || !line.startsWith(prefix)) return
      const value = line.slice(prefix.length)
      if (/^[0-9]{1,4}$/.test(value) && Number(value) <= count) finish(Number(value))
    }
    bot._deliveryWatch = { check }
    const poll = setInterval(check, 100)
    const timer = setTimeout(() => finish(null), timeout)
    finish = value => {
      if (bot._deliveryWatch?.check !== check) return
      delete bot._deliveryWatch
      clearInterval(poll)
      clearTimeout(timer)
      if (started && value === null) send('cancel').catch(() => {})
      ready.resolve(false)
      dropped.resolve(false)
      bot.removeListener('deliveryReceipt', listen)
      resolve(value)
    }
    bot.on('deliveryReceipt', listen)
  })
  const send = async arg => bot.transport.call('chat.send', { message: '/idkdrop ' + nonce + ' ' + arg })
  // Paper can schedule slash commands ahead of earlier inventory packets.
  // Never send an end marker until Paper observed this complete THROW batch.
  async function ack (phase) {
    const timer = setTimeout(() => phase.resolve(false), 1000)
    const seen = await phase.promise
    clearTimeout(timer)
    if (!seen) throw new Error('delivery marker missing')
  }
  return {
    async start () {
      started = true
      await send([recipientId, item, count].join(' '))
      await ack(ready)
    },
    async seal () {
      await ack(dropped)
      sealing = true
      await send('end')
    },
    cancel: () => finish(null),
    receipt
  }
}

module.exports = { enabled, observe }
