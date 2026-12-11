'use strict'
// h0lo.72 ratchet: the bot acquires what it misses instead of chatting why
// it can't. Every string literal in bot/src that reads like a refusal must
// be in the checked-in allowlist; the list may only shrink (stale entries
// fail too). Regenerate after removing refusals: NO_REFUSAL_UPDATE=1.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SRC = path.join(__dirname, '..', 'src')
const LIST = path.join(__dirname, 'no-refusal-chat.allow.txt')
const RX = /can't|cannot|not possible|unable|unavailable|give up|giving up|nothing to|no room|no safe|failed/i
const LIT = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? files(p) : e.name.endsWith('.js') ? [p] : []
  })
}

function hits() {
  const out = new Set()
  for (const f of files(SRC)) {
    const rel = path.relative(SRC, f)
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const t = line.trim()
      if (t.startsWith('//') || t.startsWith('*') || /console\.(log|warn|error)\(/.test(t)) continue
      const refusing = /\b(?:giveOr)?[rR]efuse\(/.test(t) // every line handed to the refusal seam counts, whatever its wording
      for (const m of t.match(LIT) || []) {
        // a refusal phrase, but not a bare status token ('failed:no-table')
        if ((refusing || RX.test(m)) && /\s/.test(m)) out.add(`${rel}\t${m.replace(/\s+/g, ' ')}`)
      }
    }
  }
  return [...out].sort()
}

test('no new refusal chat literals (allowlist only shrinks)', () => {
  const now = hits()
  if (process.env.NO_REFUSAL_UPDATE) fs.writeFileSync(LIST, now.join('\n') + '\n')
  const allow = new Set(fs.readFileSync(LIST, 'utf8').split('\n').filter(Boolean))
  const added = now.filter((h) => !allow.has(h))
  const stale = [...allow].filter((h) => !now.includes(h))
  assert.deepEqual(added, [], 'new refusal lines: acquire the missing thing instead, or justify in the allowlist')
  assert.deepEqual(stale, [], 'allowlist entries no longer in src: delete them (the list only shrinks)')
})
