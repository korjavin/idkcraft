'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { handleChat } = require('../src/index')
const { COMMANDS, CHAT_LIMIT, lookupCommand, detailLine, helpPages, helpReply } = require('../src/commands')

function chatBot() {
  return {
    username: 'IdkBot',
    players: { Steve: { username: 'Steve', entity: { position: { x: 0, y: 64, z: 0 } } } },
    chats: [],
    chat(m) { this.chats.push(String(m)) },
  }
}

describe("help command (idkcraft-kae)", () => {
  // g0z.3: the castle commands outgrew one line — 'help' is page 1 and
  // the pages together name every command.
  it("'help' pages are <= 256 chars each and name every command", () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'help')
    assert.equal(bot.chats.length, 1)
    assert.equal(bot.chats[0], helpReply(1))
    const pages = helpPages()
    for (const p of pages) assert.ok(p.length <= CHAT_LIMIT, `help page is ${p.length} chars`)
    const all = pages.join('\n')
    for (const cmd of COMMANDS.filter((c) => !c.on)) {
      for (const n of cmd.names) assert.ok(all.includes(n), `help lists ${n}`)
    }
    assert.ok(pages[pages.length - 1].includes('help <command>'))
    if (pages.length > 1) assert.ok(pages[0].includes('say help 2'))
  })

  it("'plan' is in help only with BOT_LLM_ORDERS on (vf8e.6)", () => {
    const saved = { on: process.env.BOT_LLM_ORDERS, key: process.env.ANTHROPIC_API_KEY }
    try {
      delete process.env.BOT_LLM_ORDERS
      assert.ok(!helpPages().join('\n').includes('plan'))
      assert.equal(lookupCommand('plan'), null)
      process.env.BOT_LLM_ORDERS = '1'
      process.env.ANTHROPIC_API_KEY = 'test-key'
      assert.ok(helpPages().join('\n').includes('plan'))
      assert.equal(lookupCommand('plan').usage, 'plan <order>')
    } finally {
      for (const [k, v] of [['BOT_LLM_ORDERS', saved.on], ['ANTHROPIC_API_KEY', saved.key]]) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it("'help status' reports the what/who-chose/why/blocks rewrite (gwvg A8)", () => {
    assert.equal(lookupCommand('status').what, 'reports what the bot does, who chose it and why, what blocks it')
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'help status')
    assert.ok(bot.chats[0].includes('who chose it and why'), bot.chats[0])
  })

  it("'help find me' explains find me; aliases resolve", () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'help find me')
    assert.equal(bot.chats.length, 1)
    assert.ok(bot.chats[0].includes('find me <block>'))
    assert.ok(bot.chats[0].includes('find me iron'))
    const alias = chatBot()
    handleChat(alias, null, 'Steve', 'help free')
    assert.ok(alias.chats[0].startsWith('go work:'), `alias resolves: ${alias.chats[0]}`)
  })

  it('explains shared pasture coordinates, carpets, wool and surface repairs', () => {
    const pasture = detailLine(lookupCommand('build sheep farm'))
    assert.match(pasture, /at X Y Z/)
    assert.match(pasture, /northwest corner at feet level/)
    assert.match(lookupCommand('build here').what, /carpet.*homes and castles/)
    assert.match(lookupCommand('bring me').what, /shears.*sheep alive/)
    assert.match(lookupCommand('patch').what, /12x12.*32 blocks deep.*dirt surface/)
    assert.match(lookupCommand('tidy').what, /debris/)
  })

  it("'help <unknown>' points at help instead of staying silent", () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'help zzz')
    assert.equal(bot.chats.length, 1)
    assert.ok(bot.chats[0].includes('unknown command'))
    assert.ok(bot.chats[0].includes('say help'))
  })

  it("bare 'find me' hints usage instead of staying silent", () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'find me')
    assert.deepEqual(bot.chats, ['try: find me iron'])
  })

  it("'help 2' pages through handleChat; out-of-range names the list", () => {
    const keep = COMMANDS.length
    try {
      for (let i = 0; i < 30; i++) COMMANDS.push({ names: [`cmd${i}name`], usage: `cmd${i}name`, what: 'filler', example: `cmd${i}name` })
      const paged = chatBot()
      handleChat(paged, null, 'Steve', 'help 2')
      assert.deepEqual(paged.chats, [helpReply(2)])
    } finally {
      COMMANDS.length = keep
    }
    const missing = chatBot()
    handleChat(missing, null, 'Steve', 'help 99')
    assert.deepEqual(missing.chats, ['no help page 99 — say help for the list'])
  })

  it('long topics are capped so the reply stays within 256 chars', () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', `help ${'x'.repeat(251)}`)
    assert.equal(bot.chats.length, 1)
    assert.ok(bot.chats[0].length <= CHAT_LIMIT, `capped reply is ${bot.chats[0].length} chars`)
    const page = chatBot()
    handleChat(page, null, 'Steve', `help ${'9'.repeat(251)}`)
    assert.ok(page.chats[0].length <= CHAT_LIMIT)
  })

  it('unrelated chatter stays silent', () => {
    const bot = chatBot()
    handleChat(bot, null, 'Steve', 'hello bot')
    assert.deepEqual(bot.chats, [])
  })

  it('every help reply fits the 256-char chat limit', () => {
    assert.ok(helpReply(1).length <= CHAT_LIMIT)
    for (const cmd of COMMANDS) {
      const line = detailLine(cmd)
      assert.ok(line.length <= CHAT_LIMIT, `${cmd.names[0]} detail is ${line.length} chars`)
    }
    // Overflow path: filler entries forcing 2+ pages must all fit, and
    // 'help 2' must return the second page.
    const keep = COMMANDS.length
    try {
      for (let i = 0; i < 30; i++) COMMANDS.push({ names: [`cmd${i}name`], usage: `cmd${i}name`, what: 'filler', example: `cmd${i}name` })
      const pages = helpPages()
      assert.ok(pages.length > 1, 'fillers force overflow')
      for (const page of pages) assert.ok(page.length <= CHAT_LIMIT, `page is ${page.length} chars`)
      assert.equal(helpReply(2), pages[1])
      assert.equal(helpReply(99), null)
    } finally {
      COMMANDS.length = keep
    }
  })

  it('every command handleChat understands is in COMMANDS', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'chat.js'), 'utf8')
    const literals = [...src.matchAll(/msg === '([^']+)'/g)].map((m) => m[1])
    const starts = [...src.matchAll(/msg\.startsWith\('([^']+)'\)/g)]
      .map((m) => m[1].trim())
      .filter(Boolean)
    const heads = [...src.matchAll(/msg\.match\(\/\^([a-z ]+)/g)]
      .map((m) => (m[1] || '').trim())
      .filter(Boolean)
    assert.ok(literals.length > 0, 'scanner found exact-match commands')
    const names = COMMANDS.flatMap((c) => c.names)
    for (const lit of [...literals, ...starts]) {
      assert.ok(names.includes(lit), `COMMANDS covers handleChat literal '${lit}'`)
    }
    for (const head of heads) {
      assert.ok(names.includes(head), `COMMANDS covers handleChat pattern head '${head}'`)
    }
    assert.ok(lookupCommand('bring me'), 'bring me resolves (prefix included)')
  })
})
