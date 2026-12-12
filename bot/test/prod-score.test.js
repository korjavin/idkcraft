'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { score } = require('../tools/prod-score')

const L = (t, msg, d = '2026-10-19') => `${d} ${t} ${msg}`
const fixture = [
  L('23:00:00', 'spawned as IdkBot2'),
  L('23:00:01', 'goal step=castle prev=gather source=fsm fsm=castle why=x menu=a facts=day castle=stone-batch'),
  L('23:00:02', 'castle 100/2048'),
  L('23:00:03', 'decision source=fsm action=castle sprint=false dist=none'),
  L('23:00:04', 'decision source=fsm action=gather sprint=false dist=none'),
  L('23:00:05', 'decision source=fsm action=stay sprint=false dist=none'),
  L('23:00:06', 'decision source=fsm action=castlefetch sprint=false dist=none'),
  L('23:00:07', 'castlefetch stone: need 40 more'),
  L('23:00:30', 'goal step=castle prev=castlefetch source=fsm fsm=castle why=x force=castle-word menu=a facts=day castle=stone-batch'),
  L('23:00:31', 'castlefetch stone: need 24 more'),
  L('23:01:31', 'castlefetch stone: leg over (done) ticks dig=30 walk=60 other=1 starts=1 dug=20 blocks=+20 target=24 wall=60s'),
  L('23:02:00', 'castlefetch planks: need 4 more'),
  L('23:02:10', 'castlefetch planks: leg over (failed) ticks dig=0 walk=5 other=0 starts=1 dug=0 blocks=+0 target=4 wall=10s'),
  L('23:02:11', 'goal step=gather prev=castlefetch source=fsm fsm=gather why=step-failed fail=failed:no-planks menu=a facts=day castle=planks-batch'),
  L('23:02:11', 'castlefetch planks: failed:no-planks'),
  L('23:02:11', 'step failed:no-planks'),
  L('23:02:12', 'build-stall castle: 3 cells unplaced e.g. 1,2,3'),
  L('23:02:13', 'castle blocked 1 2 3 stone (x) try 1, retry in 5s'),
  L('23:02:14', 'skill run skill=mine-x kind=a outcome=done ticks=3'),
  L('23:02:14', 'skill mine-x banned fails=3 last=failed'),
  L('23:02:14', 'dig slow stone expect=10 ticks=30 client=1 wall=1 rpc=1'),
  L('23:20:00', 'castle 100/2048'),
  L('23:30:00', 'castle 130/2048'),
  L('00:10:00', 'castle 150/2048', '2026-10-20'),
  L('00:10:01', 'death health=0 hostiles=1 at 1 2 3', '2026-10-20'),
].join('\n')

test('prod-score: whole-file block', () => {
  const out = score(fixture)
  assert.match(out, /placed=100->150 \(\+50\)/)
  assert.match(out, /share=castle:25,castlefetch:25,house:25,idle\+stay:25,other:0/)
  assert.match(out, /fetch: legs=3 finished=1 cut-by=force=castle-word:1 stone=\+20 3\.0 s\/stone/)
  assert.match(out, /walk\/dig=2\.17 dead=1 top-fail=no-planks:2 flat=2 longest=40@/)
  assert.match(out, /build-stall=1 build-miss=1 dig-slow\/h=\S+ skills=1\/1/)
  assert.match(out, /deaths=1/)
})

test('prod-score: a stall running to the window end and across a quiet day counts', () => {
  const log = [
    L('08:00:00', 'castle 1500/2048'),
    L('20:00:00', 'decision source=fsm action=gather sprint=false dist=none'),
    L('01:00:00', 'decision source=fsm action=gather sprint=false dist=none', '2026-10-20'),
  ].join('\n')
  assert.match(score(log), /placed=1500->1500 \(\+0\)[\s\S]*flat=1 longest=1020@gather/)
  assert.match(score(log, { day: true }), /== 2026-10-19[\s\S]*flat=1 longest=720@gather[\s\S]*== 2026-10-20\nplaced=1500->1500/)
})

test('prod-score: parked castle is not an active order', () => {
  const log = [
    L('08:00:00', 'goal step=idle prev=gather source=fsm fsm=idle why=x menu=a facts=day castle=parked'),
    L('08:00:01', 'decision source=fsm action=gather sprint=false dist=none'),
  ].join('\n')
  assert.match(score(log), /share=castle:0,castlefetch:0,house:0,idle\+stay:0,other:0/)
})

test('prod-score: --day splits at UTC midnight', () => {
  const out = score(fixture, { day: true })
  assert.match(out, /== 2026-10-19\nplaced=100->130 \(\+30\)/)
  assert.match(out, /== 2026-10-20\nplaced=130->150 \(\+20\)/)
})

test('prod-score: S10 choose column (3 lines per outcome)', () => {
  const C = (t, msg) => L(t, msg)
  const log = [
    // ok x3 (all install a plan, so each gets a matching end line)
    C('10:00:00', 'llm choose regime=castle-stalled trigger=idle outcome=ok plan=mine stone>gather wood need="stone for walls" why="keep feeding" tokens=10/20 ms=800'),
    C('10:00:01', 'llm choose regime=no-order trigger=explore outcome=ok plan=gather wood need="wood for chests" why="stockpile low" tokens=10/20 ms=900'),
    C('10:00:02', 'llm choose regime=castle-stalled trigger=stay outcome=ok plan=mine stone need="stone for walls" why="walls want stone" tokens=10/20 ms=700'),
    C('10:05:00', 'llm order end text="choose work: castle-stalled" result=done step=2/2 dur=120s'),
    C('10:06:00', 'llm order end text="choose work: no-order" result=done step=1/1 dur=600s'),
    C('10:07:00', 'llm order end text="choose work: castle-stalled" result=failed:timeout step=1/2 dur=60s'),
    C('10:08:00', 'llm order end text="choose work: castle-stalled" result=replaced'),
    // empty x3 (no plan, no end line)
    C('10:01:00', 'llm choose regime=castle-stalled trigger=rest outcome=empty plan=- need="a dragon" why="nothing helps" tokens=10/20 ms=800'),
    C('10:01:01', 'llm choose regime=castle-stalled trigger=idle outcome=empty plan=- need="a crane" why="nothing helps" tokens=10/20 ms=800'),
    C('10:01:02', 'llm choose regime=no-order trigger=stay outcome=empty plan=- need="a griffin" why="nothing helps" tokens=10/20 ms=800'),
    // budget x3
    C('10:02:00', 'llm choose regime=castle-stalled trigger=idle outcome=budget plan=- need="" why="" tokens=0/0 ms=5'),
    C('10:02:01', 'llm choose regime=castle-stalled trigger=idle outcome=budget plan=- need="" why="" tokens=0/0 ms=5'),
    C('10:02:02', 'llm choose regime=no-order trigger=explore outcome=budget plan=- need="" why="" tokens=0/0 ms=5'),
    // error x3
    C('10:03:00', 'llm choose regime=castle-stalled trigger=idle outcome=error plan=- need="" why="" tokens=0/0 ms=3000'),
    C('10:03:01', 'llm choose regime=castle-stalled trigger=stay outcome=error plan=- need="" why="" tokens=0/0 ms=3000'),
    C('10:03:02', 'llm choose regime=no-order trigger=rest outcome=error plan=- need="" why="" tokens=0/0 ms=3000'),
    // timeout x3
    C('10:04:00', 'llm choose regime=castle-stalled trigger=idle outcome=timeout plan=- need="" why="" tokens=0/0 ms=15000'),
    C('10:04:01', 'llm choose regime=no-order trigger=explore outcome=timeout plan=- need="" why="" tokens=0/0 ms=15000'),
    C('10:04:02', 'llm choose regime=castle-stalled trigger=stay outcome=timeout plan=- need="" why="" tokens=0/0 ms=15000'),
  ].join('\n')
  const out = score(log)
  assert.match(out, /choose: calls=15 castle-stalled=10 no-order=5 ok=3 empty=3 budget=3 error=3 timeout=3 other=0 done=2 failed=1 replaced=1 med-dur=120s/)
  assert.match(out, /top-step=mine stone:2,gather wood:1/)
  assert.match(out, /top-need="stone for walls":2/)
})

test('prod-score: choose top-err attributes error reasons (bv9x)', () => {
  const C = (t, msg) => L(t, msg)
  const log = [
    C('10:03:00', 'llm choose regime=no-order trigger=idle outcome=error plan=- need="" why="" tokens=0/0 ms=3000 err="llm http 401"'),
    C('10:03:01', 'llm choose regime=no-order trigger=stay outcome=error plan=- need="" why="" tokens=0/0 ms=3000 err="llm http 401"'),
    C('10:03:02', 'llm choose regime=no-order trigger=rest outcome=error plan=- need="" why="" tokens=0/0 ms=3000'),
  ].join('\n')
  const out = score(log)
  assert.match(out, /top-err=llm http 401:2/)
})

test('prod-score: prep ledger wait seconds per bot and tuple, native markers (qxql.127.14)', () => {
  const P = (bot, reason, wall) => `fleet prep ledger bot=${bot} state=exhausted reason=${reason} prep=protected gate=g wall=${wall} root=valid alts=- component=4 stone=30/24 planks=0 pack=9/36`
  const log = [
    L('10:00:00', P('A', 'stone-reserve-met', 'no-route')),
    L('10:01:00', P('A', 'stone-reserve-met', 'no-route')), // heartbeat
    L('10:02:00', P('A', 'no-source', 'peer-builder')),
    L('10:30:00', P('A', 'no-source', 'peer-builder')), // a long gap is capped at 90s
    L('10:00:30', P('B', 'stone-reserve-met', 'no-route')),
    L('10:00:40', P('B', 'stone-reserve-met', 'no-route')),
    L('10:05:00', 'castle quarry: rejoining a verified return tread'),
    L('10:05:01', 'castle access started steps=2 landing=1,2,3'),
    L('10:05:02', 'castle access finished'),
    L('10:05:03', 'share retreat outcome=done'),
    L('10:05:04', 'fleet prep pick craft started'),
    L('10:05:05', 'goal step=stockpile prev=castle source=fsm fsm=stockpile why=fleet-prep-inventory-full menu=a'),
    L('10:05:06', 'castle capacity bank approach arrived steps=3'),
  ].join('\n')
  const out = score(log)
  assert.match(out, /prep: top=stone-reserve-met\|protected\|g\|no-route\|valid:130s,no-source\|protected\|g\|peer-builder\|valid:90s marks=quarry-rejoin:1,capacity-bank:1,pick-craft:1,wall-start:1,wall-finish:1,share-retreat:1,full-pack-bank:1/)
  assert.match(out, /prep A: stone-reserve-met\|protected\|g\|no-route\|valid:120s,no-source\|protected\|g\|peer-builder\|valid:90s/)
  assert.match(out, /prep B: stone-reserve-met\|protected\|g\|no-route\|valid:10s/)
})

test('prod-score: a prep wait ends on other work and runs across midnight', () => {
  const P = 'fleet prep ledger bot=A state=exhausted reason=r prep=p gate=g wall=w root=valid alts=- component=1 stone=0/24 planks=0 pack=1/36'
  const log = [
    L('10:00:00', P),
    L('10:00:05', 'decision source=goal-fsm action=castle sprint=false why=fleet-prep-wait'),
    L('10:00:20', 'decision source=goal-fsm action=castlefetch sprint=false why=x'),
    L('10:00:50', P),
    L('23:59:30', P),
    L('00:00:30', P, '2026-10-20'),
  ].join('\n')
  assert.match(score(log), /prep A: r\|p\|g\|w\|valid:170s/) // 20 until other work, 90 capped gap, 60 across midnight
  assert.match(score(log, { day: true }), /== 2026-10-20[\s\S]*prep A: r\|p\|g\|w\|valid:60s/)
})

test('prod-score: idle seconds per reason per bot (h0lo.1)', () => {
  const out = score([
    L('10:00:00', 'idle bot=A reason=enclosed secs=60 source=reflex action=idle step=castle allowed=0'),
    L('10:01:00', 'idle bot=A reason=stone-reserve-met secs=30 source=goal-fsm action=castle step=castle allowed=0'),
    L('10:01:30', 'idle bot=B reason=sleeping secs=40 source=goal-fsm action=rest step=rest allowed=1'),
    L('10:02:00', 'idle bot=A reason=enclosed secs=10 source=reflex action=idle step=castle allowed=0'),
  ].join('\n'), { day: true })
  assert.match(out, /idle A: total=100s allowed=0s top=enclosed:70s,stone-reserve-met:30s/)
  assert.match(out, /idle B: total=40s allowed=40s top=sleeping:40s/)
})

test('prod-score: count only stationary finished retreat holds per block, independent of allowed idle', () => {
  // Decision and pathSuffix fields from src/index.js.
  const done = 'decision source=retreat-hold action=retreat sprint=false dist=none moving=false path=none reset=none why=nogoal:retreat:done'
  const log = [
    L('23:58:00', 'idle bot=A reason=undeclared-retreat-hold secs=60 source=retreat-hold action=retreat step=retreat allowed=1'),
    L('23:58:01', done),
    L('23:59:59', done),
    L('00:00:00', done.replace('done', 'running'), '2026-10-20'),
    L('00:00:01', done.replace('moving=false', 'moving=true'), '2026-10-20'),
    L('00:00:02', done.replace('action=retreat', 'action=fight'), '2026-10-20'),
    L('00:00:03', done.replace('action=retreat', 'action=shelter'), '2026-10-20'),
    L('00:00:04', done.replace('nogoal:retreat:done', 'goal-idle:reached'), '2026-10-20'),
    L('00:00:05', done.replace('source=retreat-hold', 'source=fsm'), '2026-10-20'),
    L('00:00:06', done + '-other', '2026-10-20'),
  ].join('\n')
  const daily = score(log, { day: true })
  assert.deepEqual(daily.match(/finished-retreat-hold-ticks=\d+/g), ['finished-retreat-hold-ticks=2', 'finished-retreat-hold-ticks=0'])
  assert.match(daily, /^idle A: total=60s allowed=60s top=undeclared-retreat-hold:60s$/m)
  assert.match(score(log), /^holes: .* finished-retreat-hold-ticks=2$/m)
})

test('prod-score: ISO-stamped per-bot log prints the prep section (qxql.127.21)', () => {
  // Sanitized from a real pulled per-bot log.
  const line = t => `2026-12-10T${t}Z fleet prep ledger bot=Bot2 state=exhausted reason=stone-reserve-met prep=protected gate=no-connected-stance wall=no-route root=valid alts=supply:no:stone-reserve-met component=10 stone=64/24 planks=2 pack=24/36`
  const out = score([line('11:47:47'), line('11:48:48'), '2026-12-10T11:49:00.123456789Z castle 5/10'].join('\n'), { day: true })
  assert.match(out, /^== 2026-12-10/)
  assert.match(out, /prep Bot2: stone-reserve-met\|protected\|no-connected-stance\|no-route\|valid:61s/)
})

test('prod-score: decision tier shares and LLM tokens by use (8hpy.3)', () => {
  const s = (t, m) => L(t, m)
  const out = score([
    s('10:00:00', 'stall decide goal=castle round=1 by=jev choice=a conf=0.9 why=x options=[a,b]'),
    s('10:00:01', 'stall decide goal=castle round=2 by=jev choice=b conf=0.8 why=x options=[a,b]'),
    s('10:00:02', 'stall decide goal=gather round=1 by=llm choice=a conf=0.5 why=x options=[a]'),
    s('10:00:03', 'stall decide goal=gather round=2 by=stub choice=a conf=0 why=x options=[a]'),
    s('10:00:04', 'escalation target=1,2,3 step=gather trigger=nopath call=1 plan=[walk_to] outcome=ok'),
    s('10:00:05', 'escalation target=1,2,3 step=gather trigger=nopath outcome=started'),
    s('10:00:06', 'llm choose regime=no-order trigger=idle outcome=ok plan=gather>craft need="wood" why="x" situation="y" tokens=100/20 ms=5 err=""'),
    s('10:00:07', 'llm order end text="choose work: wood" result=done dur=30s'),
    s('10:00:08', 'llm order by=Owner text="bring me x" outcome=ok plan=a tokens=50/10 ms=9'),
    s('10:00:09', 'llm call use=choose tokens=100/20'),
    s('10:00:10', 'llm call use=orders tokens=50/10'),
    s('10:00:11', 'llm call use=escalation tokens=30/5'),
    s('10:00:12', 'llm call use=stall tokens=7/3'),
  ].join('\n'))
  assert.match(out, /tier: decisions=5 jev:40 llm:40 none:20 escalations=1/)
  assert.doesNotMatch(out, /fsm:/)
  assert.match(out, /llm tokens: total=225 by-use=choose:120\(1 calls\),orders:60\(1 calls\),escalation:35\(1 calls\),stall:10\(1 calls\) needs-done\/choose-call=1\.00 tokens\/need=120/)
})

test('prod-score: choose line is zeroed without chooser lines', () => {
  assert.match(score(fixture), /choose: calls=0 .* med-dur=- top-err=none top-step=none top-need=none/)
})
