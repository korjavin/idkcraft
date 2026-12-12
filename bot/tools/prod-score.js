'use strict'

// Prod scoreboard (idkcraft-qxql.6, S10 idkcraft-qxql.11): S1-S10 of the
// idkcraft-qxql epic from a pulled bot2 log.
// Usage: node bot/tools/prod-score.js <log.txt> [--day]
// Input: one line per log message, 'YYYY-MM-DD HH:MM:SS <msg>' (the
// idkcraft-session-review recipe output). Reuses castle-replay classify().
// Prints one block per UTC day (--day) or one for the whole file. No baseline,
// no verdict: the reviewer compares before vs after.

process.env.CASTLE_LOG = process.env.CASTLE_LOG || '/dev/null' // castle-replay opens its log stream on require
const fs = require('node:fs')
const { classify, seen, resetSeen } = require('./castle-replay')

const HOUSE = new Set(['gather', 'craft', 'build', 'beds', 'light', 'stockpile'])
const FLAT_MS = 10 * 60 * 1000
const PREP_GAP_MS = 90 * 1000
// Native fleet-prep branches already logged elsewhere (qxql.127.2/.3/.7 evidence).
const PREP_MARKS = {
  'quarry-rejoin': /^castle quarry: rejoining /,
  'capacity-bank': /^castle capacity bank approach arrived /,
  'pick-craft': /^fleet prep pick craft started$/,
  'wall-start': /^castle access started /,
  'wall-finish': /^castle access finished$/,
  'share-retreat': /^share retreat outcome=/,
  'full-pack-bank': /^goal step=\S+ .*\bwhy=fleet-prep-inventory-full\b/,
}
const LINE = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.\d+)?Z?\s+(.*)$/ // qxql.127.21: docker -t stamps are ISO (T, Z)

const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}:${v}`).join(',') || 'none'
const secs = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}:${Math.round(v)}s`).join(',') || 'none'
const pct =(n, t) => (t ? Math.round((n / t) * 100) : 0)

function scoreBlock(label, rows, carryN, lastN, prepLast = {}) {
  resetSeen()
  const a = { placed: [], ticks: [], share: {}, active: false, legs: 0, stone: 0, blocks: 0, wall: 0, dead: 0, fin: 0, skillRun: 0, skillBan: 0, dig: 0, walk: 0, stall: 0, miss: 0, slow: 0, deaths: 0, tier: { jev: 0, llm: 0, none: 0 }, esc: 0, tokens: {}, choose: { calls: 0, regime: {}, outcome: {}, steps: {}, needs: {}, errs: {}, done: 0, failed: 0, replaced: 0, durs: [] } }
  if (carryN != null) a.placed.push({ at: rows[0].at, n: carryN }) // a day without a change prints no castle line
  const idle = Object.create(null) // bot names as keys
  let finishedRetreatHoldTicks = 0 // unnamed decisions, independent of the standing clock
  const prep = { bots: {}, tuples: {}, last: prepLast, marks: Object.fromEntries(Object.keys(PREP_MARKS).map(k => [k, 0])) }
  for (const { at, msg } of rows) {
    // qxql.127.14: a ledger line holds until the bot's next one, capped past the heartbeat.
    const pl = /^fleet prep ledger bot=(\S+) state=\S+ reason=(\S+) prep=(\S+) gate=(\S+) wall=(\S+) root=(\S+)/.exec(msg)
    const close = b => {
      const prev = prep.last[b]
      if (!prev) return
      const s = Math.min(at - prev.at, PREP_GAP_MS) / 1000
      prep.bots[b] ||= {}
      prep.bots[b][prev.tuple] = (prep.bots[b][prev.tuple] || 0) + s
      prep.tuples[prev.tuple] = (prep.tuples[prev.tuple] || 0) + s
      delete prep.last[b]
    }
    if (pl) {
      close(pl[1])
      prep.last[pl[1]] = { at, tuple: pl.slice(2).join('|') }
    } else if (/^decision source=/.test(msg) && !/\bwhy=fleet-prep-wait\b/.test(msg)) {
      // Decision lines carry no bot name: only a single-bot log can end a wait on one.
      const open = Object.keys(prep.last)
      if (open.length === 1) close(open[0])
    }
    const il = /^idle bot=(\S+) reason=(\S+) secs=(\d+) .*\ballowed=([01])/.exec(msg) // h0lo.1 standing clock
    if (il) {
      const b = idle[il[1]] ||= { total: 0, allowed: 0, reasons: {} }
      b.total += +il[3]
      if (il[4] === '1') b.allowed += +il[3]
      b.reasons[il[2]] = (b.reasons[il[2]] || 0) + +il[3]
    }
    for (const [k, re] of Object.entries(PREP_MARKS)) if (re.test(msg)) prep.marks[k]++
    if (msg.startsWith('spawned as ')) seen.leg = null // v2 restart: an open leg died with the process
    if (msg.startsWith('goal step=')) a.active = / castle=(?!parked\b|done\b)\S+/.test(msg)
    // classify() only tracks stone legs; every kind is a leg for the scoreboard
    const k = /^castlefetch (\S+): (need \d+ more|leg over \()/.exec(msg)
    const cm = /^castle (\d+)\/(\d+)$/.exec(msg)
    if (cm) {
      a.placed.push({ at, n: +cm[1] })
      a.active = +cm[1] < +cm[2]
    }
    const d = /^decision source=\S+ action=(\S+)/.exec(msg)
    if (d) {
      a.ticks.push({ at, step: d[1] })
      if (d[1] === 'retreat' && msg.startsWith('decision source=retreat-hold ') &&
          / moving=false(?:\s|$)/.test(msg) && / why=nogoal:retreat:done(?:\s|$)/.test(msg)) finishedRetreatHoldTicks++
      if (a.active) {
        const s = d[1] === 'castle' || d[1] === 'castlefetch' ? d[1] : HOUSE.has(d[1]) ? 'house' : d[1] === 'idle' || d[1] === 'stay' ? 'idle+stay' : 'other'
        a.share[s] = (a.share[s] || 0) + 1
      }
    }
    if (k) {
      if (k[2].startsWith('need')) a.legs++
      const lo = /^castlefetch \S+: leg over \(.*\) ticks dig=(\d+) walk=(\d+).* blocks=(\S+) .*wall=(\d+)s/.exec(msg)
      if (lo) {
        if (k[2] === 'leg over (' && /\(done\)/.test(msg)) a.fin++
        a.dig += +lo[1]
        a.walk += +lo[2]
        const gain = /^\+[1-9]\d*$/.test(lo[3])
        if (!gain) a.dead++ // dead leg: no stock gained
        if (k[1] === 'stone') { a.wall += +lo[4]; if (gain) a.blocks += +lo[3] } // dead legs cost wall time too
      }
      classify(msg.replace(/^castlefetch \S+:/, 'castlefetch stone:'), at)
    } else classify(msg, at)
    if (msg.startsWith('build-stall ')) a.stall++
    else if (msg.startsWith('castle blocked ')) a.miss++
    else if (msg.startsWith('dig slow ')) a.slow++
    else if (msg.startsWith('skill run ')) a.skillRun++
    else if (/^skill \S+ banned /.test(msg)) a.skillBan++
    else if (msg.startsWith('death health=')) a.deaths++
    const ch = /^llm choose regime=(\S+) trigger=(\S+) outcome=(\S+) plan=(.+?) need="([^"]*)"/.exec(msg)
    if (ch) {
      const c = a.choose
      c.calls++
      c.regime[ch[1]] = (c.regime[ch[1]] || 0) + 1
      c.outcome[ch[3]] = (c.outcome[ch[3]] || 0) + 1
      const em = /\berr="([^"]+)"/.exec(msg) // bv9x: attribute chooser errors (bad key vs dead route)
      if (em) c.errs[em[1]] = (c.errs[em[1]] || 0) + 1
      if (ch[4] !== '-') { const first = ch[4].split('>')[0]; c.steps[first] = (c.steps[first] || 0) + 1 }
      if (ch[5]) c.needs[ch[5]] = (c.needs[ch[5]] || 0) + 1
    }
    // 8hpy.3: decision tier (jev -> llm; FSM-resolved ticks log no stall decide, so there is no honest fsm share) and LLM tokens by use, from the logged lines.
    const sd = /^stall decide goal=\S+ .*\bby=(\S+)/.exec(msg)
    if (sd) a.tier[sd[1] === 'jev' || sd[1] === 'llm' ? sd[1] : 'none']++ // stub/fallback = no real decision
    else if (/^escalation target=.* call=\d+ .*outcome=/.test(msg)) { a.tier.llm++; a.esc++ }
    // llmCall logs one `llm call use=<use> tokens=in/out` per paid call, so every use is covered.
    const tk = /^llm call use=(\S+) tokens=(\d+)\/(\d+)/.exec(msg)
    if (tk) {
      const u = a.tokens[tk[1]] ||= { calls: 0, tin: 0, tout: 0 }
      u.calls++
      u.tin += +tk[2]
      u.tout += +tk[3]
    }
    const ce = /^llm order end text="choose work:[^"]*" result=(\S+)/.exec(msg)
    if (ce) {
      const c = a.choose
      const r = ce[1]
      if (r === 'done') c.done++
      else if (r.startsWith('failed:')) c.failed++
      else if (r === 'replaced') c.replaced++
      const dm = /\bdur=(\d+)s/.exec(msg)
      if (dm) c.durs.push(+dm[1])
    }
  }
  const t = rows.length ? rows[rows.length - 1].at - rows[0].at : 0
  const ns = a.placed.map((p) => p.n)
  if (ns.length) lastN.n = ns[ns.length - 1]
  const min = ns.length ? Math.min(...ns) : '-'
  const max = ns.length ? Math.max(...ns) : '-'
  // flat: equal-n castle lines spanning >= 10 min; dominant decision step inside the longest
  let flat = 0
  let longest = null
  for (let i = 0; i < a.placed.length;) {
    let j = i
    while (j + 1 < a.placed.length && a.placed[j + 1].n === a.placed[i].n) j++
    // castle n/total prints only on change: the last run lasts to the window end
    const end = j + 1 < a.placed.length ? a.placed[j + 1].at : rows[rows.length - 1].at
    const span = end - a.placed[i].at
    if (span >= FLAT_MS) {
      flat++
      if (!longest || span > longest.span) longest = { span, from: a.placed[i].at, end }
    }
    i = j + 1
  }
  let lstr = '-'
  if (longest) {
    const c = {}
    for (const x of a.ticks) if (x.at >= longest.from && x.at <= longest.end) c[x.step] = (c[x.step] || 0) + 1
    lstr = `${Math.round(longest.span / 60000)}@${top(c, 1).split(':')[0]}`
  }
  const tot = Object.values(a.share).reduce((x, y) => x + y, 0)
  const sh = (s) => `${s}:${pct(a.share[s] || 0, tot)}`
  const fin = a.fin
  const cuts = {}
  for (const e of seen.fetchEv) if (e.ev === 'cut') cuts[e.by] = (cuts[e.by] || 0) + 1
  const per = a.blocks > 0 ? (a.wall / a.blocks).toFixed(1) : '-'
  const c = a.choose
  const durs = [...c.durs].sort((x, y) => x - y)
  const med = durs.length ? `${durs[Math.floor(durs.length / 2)]}s` : '-'
  const ok5 = ['ok', 'empty', 'budget', 'error', 'timeout']
  const other = Object.entries(c.outcome).reduce((n, [k, v]) => (ok5.includes(k) ? n : n + v), 0)
  const needs = Object.entries(c.needs).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, v]) => `"${k.slice(0, 40)}":${v}`).join('; ') || 'none'
  const tt = a.tier.jev + a.tier.llm + a.tier.none
  const tkUse = Object.entries(a.tokens).map(([k, u]) => `${k}:${u.tin + u.tout}(${u.calls} calls)`).join(',') || 'none'
  const tkAll = Object.values(a.tokens).reduce((n, u) => n + u.tin + u.tout, 0)
  const needsPerCall = c.calls ? (c.done / c.calls).toFixed(2) : '-'
  return [
    `== ${label}`,
    `placed=${min}->${max} (+${ns.length ? max - min : 0})`,
    `share=${sh('castle')},${sh('castlefetch')},${sh('house')},${sh('idle+stay')},${sh('other')}`,
    `fetch: legs=${a.legs} finished=${fin} cut-by=${top(cuts, 4)} stone=+${a.blocks} ${per} s/stone`,
    `walk/dig=${a.dig ? (a.walk / a.dig).toFixed(2) : '-'} dead=${a.dead} top-fail=${top(seen.fails, 3)} flat=${flat} longest=${lstr}`,
    `holes: build-stall=${a.stall} build-miss=${a.miss} dig-slow/h=${t ? (a.slow / (t / 3600000)).toFixed(1) : '-'} skills=${a.skillRun}/${a.skillBan} finished-retreat-hold-ticks=${finishedRetreatHoldTicks}`,
    `deaths=${a.deaths}`,
    `prep: top=${secs(prep.tuples, 3)} marks=${Object.entries(prep.marks).map(([k, v]) => `${k}:${v}`).join(',')}`,
    ...Object.entries(prep.bots).map(([b, o]) => `prep ${b}: ${secs(o, 5)}`),
    ...Object.entries(idle).map(([b, o]) => `idle ${b}: total=${o.total}s allowed=${o.allowed}s top=${secs(o.reasons, 5)}`),
    `choose: calls=${c.calls} castle-stalled=${c.regime['castle-stalled'] || 0} no-order=${c.regime['no-order'] || 0} ok=${c.outcome.ok || 0} empty=${c.outcome.empty || 0} budget=${c.outcome.budget || 0} error=${c.outcome.error || 0} timeout=${c.outcome.timeout || 0} other=${other} done=${c.done} failed=${c.failed} replaced=${c.replaced} med-dur=${med} top-err=${top(c.errs, 3)} top-step=${top(c.steps, 5)} top-need=${needs}`,
    `tier: decisions=${tt} jev:${pct(a.tier.jev, tt)} llm:${pct(a.tier.llm, tt)} none:${pct(a.tier.none, tt)} escalations=${a.esc}`,
    `llm tokens: total=${tkAll} by-use=${tkUse} needs-done/choose-call=${needsPerCall} tokens/need=${c.done ? Math.round((a.tokens.choose ? a.tokens.choose.tin + a.tokens.choose.tout : 0) / c.done) : '-'}`,
  ].join('\n')
}

function score(text, { day = false } = {}) {
  const groups = new Map()
  for (const raw of text.split('\n')) {
    const m = LINE.exec(raw)
    if (!m) continue
    const key = day ? m[1] : 'all'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ at: Date.parse(`${m[1]}T${m[2]}Z`), msg: m[3] })
  }
  let carry = null
  const prepLast = {} // an open prep wait runs on into the next day block
  return [...groups].map(([k, rows]) => {
    const lastN = {}
    const out = scoreBlock(k, rows, carry, lastN, prepLast)
    carry = lastN.n != null ? lastN.n : carry // the last printed n (a regress lowers it)
    return out
  }).join('\n')
}

if (require.main === module) {
  const file = process.argv.slice(2).find((x) => !x.startsWith('--'))
  if (!file) { console.error('usage: node bot/tools/prod-score.js <log.txt> [--day]'); process.exit(2) }
  console.log(score(fs.readFileSync(file, 'utf8'), { day: process.argv.includes('--day') }))
}

module.exports = { score }
