'use strict'

// Unit tests for the goal arbiter (epic rw4.1): facts, FSM priority and the
// decision point. Behaviour execution is covered in tick.test.js.
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { MENU, STEP_ORDER, NEED_LOGS, NEED_PLANKS, NEED_PLANKS_V1, needPlanks, goalFacts, goalText, goalFsm, decide, chooseStep, stepWhy, restWhy, STEP_CRITERIA, ASK_INSTRUCTIONS, siteFor, FORAGE_RETRY_MS } = require('../src/goal')
const resources = require('../src/resources')
const home = require('../src/behaviours/home')
const stockpileMod = require('../src/behaviours/stockpile')

function pos(x, y, z) {
  const p = {
    x, y, z,
    distanceTo: (q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z),
    clone() { return pos(p.x, p.y, p.z) },
    floored() { return pos(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
  }
  return p
}

function goalBot({ items = [], timeOfDay = 6000, at = pos(0, 64, 0), spawn = pos(0, 64, 0) } = {}) {
  const chats = []
  return {
    chats,
    entity: { position: at },
    inventory: { items: () => items },
    time: timeOfDay === null ? undefined : { timeOfDay },
    spawnPoint: spawn,
    chat: (m) => { chats.push(m) },
  }
}

// Flat loaded chunks for siteFor (vmzq.12): unloaded ground founds nothing,
// so a test that needs a real v2 home reads flat dirt here. groundY only
// reads the block name.
function flatBot() {
  return { ...goalBot(), blockAt: (p) => ({ name: Math.floor(p.y) <= 63 ? 'dirt' : 'air' }) }
}

describe('goal constants and menu shape', () => {
  it('house budget constants', () => {
    assert.equal(NEED_LOGS, 14)
    assert.equal(NEED_PLANKS, 107) // v2: 92 walls+roof+partition + 5 floor + table 4 + door 6
    assert.equal(NEED_PLANKS_V1, 48) // adopted v1 huts keep the old budget
    assert.equal(needPlanks(null), 107) // no home: a new site is founded v2
    assert.equal(needPlanks({ site: pos(1, 2, 3) }), 48) // unmarked home: a pre-patch v1
    assert.equal(needPlanks({ site: pos(1, 2, 3), v: 1 }), 48)
    assert.equal(needPlanks({ site: pos(1, 2, 3), v: 2 }), 107)
  })

  it('menu has all twenty-five steps with feasible and chat functions', () => {
    assert.deepEqual(Object.keys(MENU).sort(), ['bank', 'beds', 'build', 'castle', 'castlefetch', 'craft', 'deliver', 'equip', 'explore', 'farm', 'farmbuild', 'forage', 'gather', 'gear', 'gocastle', 'gohome', 'heal', 'light', 'reforest', 'rest', 'shelter', 'sitebed', 'stay', 'stockpile', 'tidy'])
    for (const name of Object.keys(MENU)) {
      assert.equal(typeof MENU[name].feasible, 'function', `${name}.feasible`)
      assert.equal(typeof MENU[name].chat, 'function', `${name}.chat`)
    }
    assert.deepEqual(STEP_ORDER, ['stay', 'gohome', 'shelter', 'gocastle', 'castlefetch', 'castle', 'bank', 'sitebed', 'craft', 'equip', 'build', 'beds', 'light', 'farmbuild', 'gather', 'deliver', 'stockpile', 'gear', 'forage', 'reforest', 'farm', 'tidy', 'heal', 'explore', 'rest'])
  })
})

describe('goalFacts', () => {
  it('reads time of day on day/dusk/night boundaries', () => {
    for (const [tod, want] of [[0, 'day'], [11999, 'day'], [12000, 'dusk'], [12500, 'dusk'], [13000, 'dusk'], [13001, 'night'], [18000, 'night']]) {
      assert.equal(goalFacts(goalBot({ timeOfDay: tod }), {}).time, want, `tod=${tod}`)
    }
    assert.equal(goalFacts(goalBot({ timeOfDay: null }), {}).time, 'day') // unknown reads as day
  })

  it('counts inventory by suffix, ignores the rest', () => {
    const bot = goalBot({
      items: [
        { name: 'oak_log', count: 3 }, { name: 'birch_log', count: 2 },
        { name: 'oak_planks', count: 10 }, { name: 'crafting_table', count: 1 },
        { name: 'stone', count: 64 }, { name: 'iron_sword', count: 1 },
      ],
    })
    const facts = goalFacts(bot, {})
    assert.equal(facts.logs, 5)
    assert.equal(facts.planks, 10)
    assert.equal(facts.table, 1)
    assert.equal(facts.door, 0)
  })

  it('missing inventory counts zero without throwing', () => {
    const facts = goalFacts({ entity: { position: pos(0, 64, 0) } }, {})
    assert.equal(facts.logs, 0)
    assert.equal(facts.planks, 0)
    assert.equal(facts.table, 0)
    assert.equal(facts.door, 0)
  })

  it('home none/site/built from ctx.home', () => {
    assert.equal(goalFacts(goalBot(), {}).home, 'none')
    assert.equal(goalFacts(goalBot(), { home: { site: pos(10, 64, 10) } }).home, 'site')
    assert.equal(goalFacts(goalBot(), { home: { site: pos(10, 64, 10), built: true } }).home, 'built')
  })

  it('inside yes/no from ctx.home.interior', () => {
    const interior = { min: { x: 9, y: 63, z: 9 }, max: { x: 12, y: 66, z: 12 } }
    const ctx = { home: { site: pos(10, 64, 10), built: true, interior } }
    assert.equal(goalFacts(goalBot({ at: pos(10, 64, 10) }), ctx).inside, 'yes')
    assert.equal(goalFacts(goalBot({ at: pos(50, 64, 50) }), ctx).inside, 'no')
    assert.equal(goalFacts(goalBot(), {}).inside, 'no') // no home, no interior
  })

  it('goalText is the canonical facts line', () => {
    assert.equal(goalText({ time: 'day', logs: 3, planks: 0, table: 0, door: 0, home: 'none', inside: 'no', unlit: 0, health: 20, food: 20, known: 'none', haul: 'none', player: 'none', chest: 'no', surplus: 'no', gearHandover: 'none', gear: 'done', beds: 'none' }), 'time=day logs=few planks=none table=no door=no home=none inside=no unlit=none health=ok food=ok known=none haul=none player=none chest=no surplus=no handover=none gear=done beds=none sword=no pickaxe=no blocks=low')
    assert.equal(goalText({ time: 'night', logs: 14, planks: 107, table: 2, door: 1, home: 'built', inside: 'yes', unlit: 7, health: 4, food: 3, known: 'near', haul: 'waiting', player: 'near', chest: 'yes', surplus: 'yes', gearHandover: 'waiting', gear: 'ready', beds: 'one' }), 'time=night logs=enough planks=enough table=yes door=yes home=built inside=yes unlit=many health=low food=hungry known=near haul=waiting player=near chest=yes surplus=yes handover=waiting gear=ready beds=one sword=no pickaxe=no blocks=low')
    assert.equal(goalText({ time: 'day', logs: 0, planks: 0, table: 0, door: 0, home: 'none', inside: 'no', unlit: 0, health: 20, food: 20, known: 'none', haul: 'none', player: 'none', chest: 'no', surplus: 'no', gearHandover: 'none', gear: 'done' }).includes('beds=both'), true, 'missing beds reads both (quiet)')
    assert.equal(goalText({ time: 'day', logs: 0, planks: 0, table: 0, door: 0, home: 'built', inside: 'no', unlit: 2, health: 20, food: 20, known: 'none', haul: 'none', player: 'none', chest: 'no', surplus: 'no', gearHandover: 'none', gear: 'want' }).includes('unlit=few'), true)
    // Version-aware plank bucket (revmux body-2): a v1-sized kit reads
    // 'enough' on a v1 home (so laya still matches build there) and 'few'
    // on a v2 home or none.
    const v1line = { time: 'day', logs: 0, planks: 50, table: 1, door: 1, home: 'site', inside: 'no', unlit: 0, health: 20, food: 20, known: 'none', haul: 'none', player: 'none', chest: 'no', surplus: 'no', gearHandover: 'none', gear: 'done' }
    const v1home = { site: pos(6, 64, 0), v: 1 }
    const v2home = siteFor(flatBot(), pos(0, 64, 0))
    assert.ok(goalText(v1line, v1home).includes('planks=enough'), 'v1 budget met reads enough')
    assert.ok(goalText(v1line, v2home).includes('planks=few'), 'same kit reads few on v2')
    assert.ok(goalText(v1line).includes('planks=few'), 'no home defaults to the v2 budget')
  })
})

describe('MENU feasibility gates', () => {
  const F = (name, facts, bot, ctx) => MENU[name].feasible(facts, bot, ctx)
  const base = { time: 'day', logs: 0, planks: 0, maxPlanks: 0, table: 0, door: 0, home: 'none', tablePlaced: false, inside: 'no' }
  it('gather runs while material is missing, not once built', () => {
    assert.equal(F('gather', base), true) // empty hands: gather
    assert.equal(F('gather', { ...base, logs: 5 }), true) // mid-load: keep gathering
    // woodstarve: a built home gathers below NEED_LOGS*4 plank-equivalent, not at it
    assert.equal(F('gather', { ...base, home: 'built' }), true)
    assert.equal(F('gather', { ...base, home: 'built', planks: 56 }), false) // stock full: rest becomes reachable
  })
  it('gather finishes the load instead of deadlocking on rest', () => {
    // Review state: 1 log + 46 planks + kit. Stopping here strands a
    // sub-batch craft can never take (batch gate needs 14) — gather stays
    // feasible until the load is full, then craft/build take over.
    assert.equal(F('gather', { ...base, logs: 1, planks: 46, table: 1, door: 1 }), true)
    assert.equal(F('craft', { ...base, logs: 1, planks: 46, table: 1, door: 1 }), false)
    // Sufficient material but no site: build defaults the site to spawn
    // (bead .4 batch gate); the owner moves it with 'build here'.
    const ready = { ...base, logs: 0, planks: 108, table: 1, door: 1, home: 'none' }
    assert.equal(F('gather', ready), false)
    assert.equal(F('craft', ready), false)
    assert.equal(F('build', ready, goalBot(), {}), true)
    assert.equal(goalFsm(ready, ['rest']), 'rest')
    // Version-aware budget: a v1-sized kit ends a v1 repair gather but not a v2 one.
    const v1ctx = { home: { site: pos(6, 64, 0), v: 1 } }
    const v2ctx = { home: siteFor(flatBot(), pos(0, 64, 0)) }
    const kit = { ...base, logs: 0, planks: 50, table: 1, door: 1, home: 'site' }
    assert.equal(F('gather', kit, goalBot(), v1ctx), false)
    assert.equal(F('gather', kit, goalBot(), v2ctx), true)
  })
  it('craft starts on a full load, not on the first log', () => {
    assert.equal(F('craft', base), false)
    assert.equal(F('craft', { ...base, logs: 5 }), false) // no per-log preempt churn
    assert.equal(F('craft', { ...base, logs: 14 }), true) // full batch
    assert.equal(F('craft', { ...base, planks: 5, maxPlanks: 5 }), true) // leftovers finish table/door
    assert.equal(F('craft', { ...base, planks: 56, maxPlanks: 56, table: 1, door: 1 }), false) // nothing left to craft
  })
  it('stay holds at dusk and night inside a built home, never by day', () => {
    // Revmux 01-review loop+goal-3.
    const indoors = { ...base, home: 'built', inside: 'yes' }
    assert.equal(F('stay', { ...indoors, time: 'dusk' }), true)
    assert.equal(F('stay', { ...indoors, time: 'night' }), true)
    assert.equal(F('stay', { ...indoors, time: 'day' }), false)
    assert.equal(F('stay', { ...base, time: 'dusk', home: 'built', inside: 'no' }), false)
    assert.equal(F('stay', { ...base, time: 'night', home: 'none', inside: 'yes' }), false)
  })
  it('build works in batches from spawn or a site — never without material', () => {
    const bot = goalBot() // spawnPoint set; no blockAt: the homeless path scans nothing
    assert.equal(F('build', { ...base, planks: 48 }, goalBot({ spawn: null }), {}), false) // no home, no spawn
    assert.equal(F('build', { ...base, planks: 48 }, bot, {}), true) // homeless: defaults the site
    assert.equal(F('build', { ...base, planks: 16 }, bot, {}), true) // one full batch
    assert.equal(F('build', { ...base, planks: 15 }, bot, {}), false) // short of a batch
    const siteCtx = { home: siteFor(flatBot(), pos(0, 64, 0)) } // all cells read missing: full remainder
    const kit = { table: 1, door: 1 } // the item gate needs both held for a full remainder
    assert.equal(F('build', { ...base, ...kit, planks: 48, home: 'site' }, bot, siteCtx), true)
    assert.equal(F('build', { ...base, ...kit, planks: 15, home: 'site' }, bot, siteCtx), false)
    // item gate: only the NEXT cell gates (xoj) — a held table starts the
    // fresh site while the door is still uncrafted; a missing table for the
    // next table cell still yields (no livelock). A readable flat site: the
    // interior clear cells (rw4.19) read done on air, so the table is next.
    assert.equal(F('build', { ...base, planks: 48, table: 1, door: 0, home: 'site' }, flatBot(), siteCtx), true)
    assert.equal(F('build', { ...base, planks: 48, table: 0, door: 1, home: 'site' }, flatBot(), siteCtx), false)
  })
})

describe('goalFsm priority', () => {
  const day = { time: 'day' }
  it('night inside a built home stays', () => {
    assert.equal(goalFsm({ time: 'night' }, ['stay', 'gohome', 'craft', 'rest']), 'stay')
  })
  it('dusk with a site goes home before crafting', () => {
    assert.equal(goalFsm({ time: 'dusk' }, ['gohome', 'craft', 'gather', 'rest']), 'gohome')
  })
  it('dusk inside a built home stays (gohome hands off to stay, not roaming rest)', () => {
    // Revmux 01-review loop+goal-3: stay used to be night-only.
    assert.equal(goalFsm({ time: 'dusk' }, ['stay', 'gohome', 'craft', 'rest']), 'stay')
    assert.equal(goalFsm({ time: 'night' }, ['stay', 'gohome', 'craft', 'rest']), 'stay')
  })
  it('day: craft > build > gather > rest', () => {
    assert.equal(goalFsm(day, ['craft', 'build', 'gather', 'rest']), 'craft')
    assert.equal(goalFsm(day, ['build', 'gather', 'rest']), 'build')
    assert.equal(goalFsm(day, ['gather', 'rest']), 'gather')
    assert.equal(goalFsm(day, ['rest']), 'rest')
  })
  it('day skips night steps even when passed', () => {
    assert.equal(goalFsm(day, ['stay', 'gohome', 'rest']), 'rest')
  })
  it('empty feasible set falls back to rest', () => {
    assert.equal(goalFsm(day, []), 'rest')
  })
})

describe('atl.2 menu: forage/deliver/explore priority', () => {
  const F = (name, facts, bot, ctx) => MENU[name].feasible(facts, bot, ctx)
  // Names exactly like decide() computes them: MENU filter, then FSM rank.
  const feasibleNames = (facts, bot, ctx) => STEP_ORDER.filter((n) => {
    try { return MENU[n].feasible(facts, bot, ctx) } catch (_) { return false }
  })
  const memCtx = (cells, items) => {
    const bot = goalBot({ items: items || [] })
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop keeps gather out
    resources.noteSpots(ctx, cells, 1000)
    return { bot, ctx }
  }
  it('known ore routes to forage', () => {
    const { bot, ctx } = memCtx([{ x: 5, y: 60, z: 0, name: 'iron_ore' }], [{ name: 'stone_pickaxe', count: 1 }])
    ctx.gear = { saidNeed: 'want-logs' } // ipn.3: need announced, fetchers run
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.known, 'near')
    assert.equal(F('forage', facts), true)
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'forage')
  })
  it('waiting haul plus player routes to deliver first', () => {
    const { bot, ctx } = memCtx(
      [{ x: 5, y: 60, z: 0, name: 'iron_ore' }],
      [{ name: 'stone_pickaxe', count: 1 }, { name: 'raw_iron', count: 8 }])
    ctx.haul = { raw_iron: 8 }
    bot.players = { P: { username: 'P', entity: { position: pos(2, 64, 0) } } }
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.haul, 'waiting')
    assert.equal(facts.player, 'near')
    assert.equal(F('deliver', facts), true)
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'deliver')
  })
  it('nothing known routes to explore once built', () => {
    const bot = goalBot()
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, gear: { saidNeed: 'want-logs' }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop; ipn.3: need announced
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.known, 'none')
    assert.equal(F('explore', facts), true)
    assert.equal(F('forage', facts), false)
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'explore')
  })
  it('pre-house gaps rest: explore waits for the house', () => {
    // Full kit but nowhere to build (no home, no spawn origin): rw4 steps
    // all refuse, explore stays gated, rest fills the gap.
    const bot = goalBot({
      // Geared (atl.6): a tool-less kit with a table would rearm first.
      items: [{ name: 'oak_planks', count: 108 }, { name: 'crafting_table', count: 1 }, { name: 'oak_door', count: 1 },
        { name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }],
      spawn: null,
    })
    const ctx = {}
    const facts = goalFacts(bot, ctx)
    assert.equal(F('explore', facts), false)
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'rest')
  })
  it('night safety beats a waiting haul', () => {
    const bot = goalBot({ timeOfDay: 15000, items: [{ name: 'coal', count: 8 }] })
    const ctx = { home: { built: true }, haul: { coal: 8 } }
    bot.players = { P: { username: 'P', entity: { position: pos(2, 64, 0) } } }
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.time, 'night')
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'gohome')
  })
  it('nobody online parks deliver: the forage loop continues (dxl)', () => {
    const { bot, ctx } = memCtx(
      [{ x: 5, y: 60, z: 0, name: 'iron_ore' }],
      [{ name: 'stone_pickaxe', count: 1 }, { name: 'raw_iron', count: 8 }])
    ctx.haul = { raw_iron: 8 }
    ctx.gear = { saidNeed: 'want-logs' } // ipn.3: need announced, fetchers run
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.player, 'none')
    assert.equal(F('deliver', facts), false)
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'forage')
  })
  it('a batched haul with nobody online banks in the chest (atl.14)', () => {
    const { bot, ctx } = memCtx(
      [{ x: 5, y: 60, z: 0, name: 'iron_ore' }],
      [{ name: 'stone_pickaxe', count: 1 }, { name: 'raw_iron', count: 16 }])
    ctx.haul = { raw_iron: 16 }
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.surplus, 'yes')
    assert.equal(goalFsm(facts, feasibleNames(facts, bot, ctx)), 'stockpile')
  })
  it('surplus fact sees the bed reserve (no stockpile re-pick loop)', () => {
    // Ladder done (ipn.8): this pins the BED keep, not the gear reserve.
    const items = [{ name: 'white_wool', count: 11 }, { name: 'oak_planks', count: 6 },
      { name: 'iron_pickaxe', count: 1 }, { name: 'diamond_pickaxe', count: 1 }]
    const given = { gearGiven: { ...stockpileMod.GEAR_OWNER_WANT } }
    const v2 = { home: { v: 2, site: pos(10, 64, 20) }, ...given }
    assert.equal(goalFacts(goalBot({ items }), v2).surplus, 'no', 'reserved-only pack: nothing to deposit')
    assert.equal(goalFacts(goalBot({ items }), { ...given }).surplus, 'yes', 'no bedroom: the same pack is surplus')
  })
  it('criteria name one fact each', () => {
    assert.ok(STEP_CRITERIA.forage.includes('known is near'))
    assert.ok(STEP_CRITERIA.deliver.includes('haul is waiting'))
    assert.ok(STEP_CRITERIA.explore.includes('known is none'))
    assert.ok(STEP_CRITERIA.stockpile.includes('handover is waiting'))
    assert.ok(STEP_CRITERIA.gear.includes('forge'))
    assert.ok(STEP_CRITERIA.gather.includes('beds is none or one'), 'bed top-up mirrors the feasible clause')
    assert.ok(!STEP_CRITERIA.gather.includes('owed'), 'criterion words match the state buckets exactly')
    assert.ok(!STEP_CRITERIA.gather.includes('single-wood'))
  })
  it('decide picks forage when a find is known', async () => {
    const bot = goalBot({ items: [{ name: 'stone_pickaxe', count: 1 }] })
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, brain: {}, gear: { saidNeed: 'want-logs' }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop; ipn.3: need announced
    resources.noteSpots(ctx, [{ x: 5, y: 60, z: 0, name: 'iron_ore' }], 1000)
    const r = await decide(bot, ctx)
    assert.deepEqual(r, { action: 'forage', sprint: false, source: 'goal-fsm' })
    assert.equal(ctx.step, 'forage')
  })
})

describe('bt8s: a known flip never re-picks forage before the bound', () => {
  it('failed forage holds past near/none flips, retries after the bound', async () => {
    const bot = goalBot({ items: [{ name: 'stone_pickaxe', count: 1 }] })
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, brain: {}, gear: { saidNeed: 'want-logs' }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop
    resources.noteSpots(ctx, [{ x: 5, y: 60, z: 0, name: 'iron_ore' }], 1000)
    assert.equal((await decide(bot, ctx)).action, 'forage')
    ctx.stepStatus = 'failed:unreachable'
    assert.equal((await decide(bot, ctx)).action, 'explore', 'held: no churn')
    // The rig flip: known moves near->none->near while a bystander bucket
    // (a player in range) moves the text off the failure line, releasing
    // the text-keyed hold — the time hold must still bind.
    resources.forget(ctx, 5, 60, 0)
    bot.players = { P: { username: 'P', entity: { position: pos(2, 64, 0) } } }
    ctx.stepStatus = 'running' // explore leg still walking
    assert.equal(goalFacts(bot, ctx).known, 'none')
    assert.equal((await decide(bot, ctx)).action, 'explore')
    resources.noteSpots(ctx, [{ x: 5, y: 60, z: 0, name: 'iron_ore' }], 1000)
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.known, 'near')
    assert.equal(MENU.forage.feasible(facts, bot, ctx), false)
    assert.equal((await decide(bot, ctx)).action, 'explore', 'known flipped back, still held')
    // The bound passes: the same facts re-pick honestly.
    ctx.stepFail.forage.at -= FORAGE_RETRY_MS + 1
    ctx.stepStatus = 'done' // explore leg over
    assert.equal((await decide(bot, ctx)).action, 'forage', 'bounded: retries after the bound')
  })
})

describe('4dse: a known flicker never flips forage<->explore', () => {
  // Prod shape: memory holds only iron/lapis with no pickaxe (pickaxe gate
  // nulls every cell), so known=near rests on one cow at the 48-block edge.
  const flickerSetup = () => {
    const bot = goalBot({ items: [] })
    bot.entities = { 1: { id: 1, name: 'cow', position: pos(47.5, 64, 0) } }
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, brain: {}, gear: { saidNeed: 'want-logs' }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop
    resources.noteSpots(ctx, [
      { x: 5, y: 60, z: 0, name: 'iron_ore' },
      { x: 6, y: 60, z: 0, name: 'lapis_ore' },
    ], 1000)
    return { bot, ctx }
  }
  it('a cow at the 48-block edge: <=1 step switch over 20 flickering ticks', async () => {
    const { bot, ctx } = flickerSetup()
    // Sanity: memory alone never reads near (pickaxe gate), the cow decides it.
    bot.entities[1].position = pos(48.5, 64, 0)
    assert.equal(goalFacts(bot, ctx).known, 'none')
    bot.entities[1].position = pos(47.5, 64, 0)
    assert.equal(goalFacts(bot, ctx).known, 'near')
    let switches = 0
    let last = null
    for (let tick = 0; tick < 20; tick++) {
      bot.entities[1].position = pos(tick % 2 ? 48.5 : 47.5, 64, 0)
      if (ctx.step) ctx.stepStatus = 'running' // legs never finish (prod: preempted every tick)
      const r = await decide(bot, ctx)
      if (last !== null && r.action !== last) switches++
      last = r.action
    }
    assert.ok(switches <= 1, `known flicker flipped the step ${switches} times in 20 ticks`)
  })
  it('a real situation change still preempts the held leg', async () => {
    const { bot, ctx } = flickerSetup()
    assert.equal((await decide(bot, ctx)).action, 'forage')
    bot.time = { timeOfDay: 15000 } // night falls mid-leg
    ctx.stepStatus = 'running'
    assert.equal((await decide(bot, ctx)).action, 'gohome')
  })
  it('a fresh forage pick restarts at plan, never resumes the stale leg', async () => {
    const { bot, ctx } = flickerSetup()
    assert.equal((await decide(bot, ctx)).action, 'forage') // cow near
    // The interrupted leg: mid-walk at the old animal, announcement spent.
    ctx.forage = { phase: 'walk', target: { kind: 'food', name: 'cow', id: 999 }, announced: true }
    bot.entities[1].position = pos(48.5, 64, 0) // cow out of range
    ctx.stepStatus = 'done' // leg over: an honest re-pick may leave
    assert.equal((await decide(bot, ctx)).action, 'explore')
    bot.entities[1].position = pos(47.5, 64, 0) // cow back in range
    ctx.stepStatus = 'done'
    assert.equal((await decide(bot, ctx)).action, 'forage')
    assert.equal(ctx.forage, null, 'fresh pick drops the stale leg (the behaviour re-inits at plan)')
  })
  it('a fresh forage pick banks the interrupted run partial haul, still resets (sqg2)', async () => {
    const { bot, ctx } = flickerSetup()
    assert.equal((await decide(bot, ctx)).action, 'forage') // cow near
    // The interrupted leg: mid-walk at the old animal, 3 beef picked up
    // since its startInv baseline.
    ctx.forage = { phase: 'walk', target: { kind: 'food', name: 'cow', id: 999 }, announced: true, startInv: { beef: 0 }, drops: { beef: true } }
    bot.inventory.items().push({ name: 'beef', count: 3 })
    bot.entities[1].position = pos(48.5, 64, 0) // cow out of range
    ctx.stepStatus = 'done' // leg over: an honest re-pick may leave
    assert.equal((await decide(bot, ctx)).action, 'explore')
    bot.entities[1].position = pos(47.5, 64, 0) // cow back in range
    ctx.stepStatus = 'done'
    assert.equal((await decide(bot, ctx)).action, 'forage')
    assert.equal(ctx.forage, null, 'fresh pick still drops the stale leg')
    assert.deepEqual(ctx.haul, { beef: 3 }, 'interrupted run partial haul banked, not dropped')
  })
})

describe('atl.4 livelock guard: a holding failure bars its step', () => {
  const logsBot = (n, at, extra) => {
    const items = []
    for (let i = 0; i < n; i++) items.push({ name: 'oak_log', count: 1 })
    if (Array.isArray(extra)) items.push(...extra)
    return goalBot({ items, at: at || pos(0, 64, 0) })
  }
  it('failed gather is infeasible while the log count stands, alone day explores', async () => {
    // gyw: gather still holds (atl.4), but the stranded hard state opens
    // pre-build explore on an alone day — the menu moves instead of idling.
    // Night and company still rest (see gather-relocate.test.js).
    const bot = logsBot(9)
    const ctx = { home: { site: pos(10, 64, 10) }, gather: { final: 'failed:unreachable', atLogs: 9 }, brain: {} }
    const facts = goalFacts(bot, ctx)
    assert.equal(facts.logs, 9)
    assert.equal(MENU.gather.feasible(facts, bot, ctx), false)
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'explore')
  })
  it('failed gather routes to explore once the house stands', async () => {
    // atl.2 menu: the atLogs final outlives the home transition, so the
    // FSM takes explore instead of re-picking gather or idling on rest.
    // (9 held logs sit under the atl.14 surplus batch, so no banking.)
    const bot = logsBot(9, null, [{ name: 'stick', count: 2 }])
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, gather: { final: 'failed:unreachable', atLogs: 9 }, brain: {}, gear: { saidNeed: 'want-ore', pantrySeen: 0 }, gearPantryBanked: 0 }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'explore')
  })
  it('new logs release gather: the final no longer holds', async () => {
    const bot = logsBot(10)
    const ctx = { home: { site: pos(10, 64, 10) }, gather: { final: 'failed:unreachable', atLogs: 9 }, brain: {} }
    const facts = goalFacts(bot, ctx)
    assert.equal(MENU.gather.feasible(facts, bot, ctx), true)
  })
  it('any failed step holds until the situation moves: craft waits, relocation releases', async () => {
    const bot = logsBot(14) // craft feasible on a full load
    const ctx = { home: { site: pos(10, 64, 10) }, brain: {}, step: 'craft', stepStatus: 'failed:no-table' }
    const first = await decide(bot, ctx)
    assert.notEqual(first.action, 'craft') // craft held at the failure point (woodstarve: a full 14-log load no longer re-picks gather)
    // Gather fails away from the point: craft's hold releases by distance.
    bot.entity.position = pos(40, 64, 0)
    ctx.stepStatus = 'failed:away'
    const second = await decide(bot, ctx)
    assert.equal(second.action, 'craft')
  })
  it('a done step retires its own hold: the next identical failure re-arms fresh', async () => {
    // Round-1 major: records never expired, so a stale failure re-armed
    // hours later. A success deletes its own record. h9z: the success must
    // move the facts — a same-text done holds instead (see the done-hold
    // test below), so the simulated rerun really crafts the load first.
    const bot = logsBot(14)
    const ctx = { home: { site: pos(10, 64, 10) }, brain: {}, step: 'craft', stepStatus: 'failed:no-table' }
    await decide(bot, ctx) // records + holds craft
    assert.ok(ctx.stepFail && ctx.stepFail.craft, 'recorded')
    const inv = bot.inventory.items() // the rerun crafts: logs -> planks
    inv.length = 0
    inv.push({ name: 'oak_planks', count: 48 })
    ctx.step = 'craft' // finishes done with moved facts
    ctx.stepStatus = 'done'
    const r = await decide(bot, ctx)
    assert.equal(ctx.stepFail.craft, undefined, 'retired by the success')
    assert.equal(r.action, 'craft')
  })
  it('new facts release the hold without moving', async () => {
    const bot = logsBot(14)
    const ctx = { home: { built: true }, brain: {}, step: 'craft', stepStatus: 'failed:no-table' }
    await decide(bot, ctx) // craft held under these facts
    ctx.haul = { coal: 5 } // banked haul flips the facts line; no player, so deliver stays out
    bot.inventory = { items: () => [{ name: 'oak_log', count: 14 }, { name: 'coal', count: 5 }] }
    ctx.step = 'gather'
    ctx.stepStatus = 'running'
    ctx.goalText = 'stale'
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'craft')
  })
})

describe('atl.4 exemptions: self-advancing failures never hold', () => {
  it('explore is re-picked after its own failure: the point is consumed', async () => {
    // Holding explore would deadlock the spiral after one river: the failed
    // point is visited and the next pick is a new target by construction.
    const bot = goalBot()
    const ctx = { home: { built: true, chest: { x: 5, y: 64, z: 1 } }, brain: {}, step: 'explore', stepStatus: 'failed:unreachable', gear: { saidNeed: 'want-logs' }, gather: { final: 'failed:no-trees', atLogs: 0 } } // woodstarve: held chop
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'explore')
  })
})

describe('decide decision point', () => {
  let origLog
  let lines
  beforeEach(() => {
    origLog = console.log
    lines = []
    console.log = (line) => { lines.push(String(line)) }
  })
  afterEach(() => { console.log = origLog })

  const goalLines = () => lines.filter((l) => l.includes('goal step='))

  it('first decision picks gather, logs and chats once', async () => {
    const bot = goalBot()
    const ctx = {}
    const r = await decide(bot, ctx)
    assert.deepEqual(r, { action: 'gather', sprint: false, source: 'goal-fsm' })
    assert.equal(ctx.step, 'gather')
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(goalLines(), [`goal step=gather prev=none source=goal-fsm fsm=gather why=start menu=gather,rest facts=${goalText(goalFacts(bot, ctx))}`])
    assert.deepEqual(bot.chats, ['now chopping wood'])
  })

  it('a failed previous step logs its status (ipn.15)', async () => {
    const bot = goalBot()
    const ctx = { step: 'stockpile', stepStatus: 'failed:no-chest' }
    await decide(bot, ctx)
    const line = goalLines().pop() || ''
    assert.match(line, / prev=stockpile .*why=step-failed fail=failed:no-chest menu=/)
  })

  it('a done previous step logs no fail= (ipn.15)', async () => {
    const bot = goalBot()
    const ctx = { step: 'stockpile', stepStatus: 'done' }
    await decide(bot, ctx)
    const line = goalLines().pop() || ''
    assert.match(line, /why=step-done menu=/)
  })

  it('step flip back within 10s chats once (f3s call-site pin)', async () => {
    // A->B->A on one ctx: the repeat next: line must be throttled. Reverting
    // the decide() call sites to plain bot.chat fails this test.
    const bot = goalBot()
    const ctx = {}
    await decide(bot, ctx)
    assert.deepEqual(bot.chats, ['now chopping wood'])
    ctx.step = 'explore'; ctx.stepStatus = 'done' // simulate a finished flip away
    const r = await decide(bot, ctx) // same facts re-decide to gather
    assert.equal(ctx.step, 'gather')
    assert.equal(r.action, 'gather')
    assert.deepEqual(bot.chats, ['now chopping wood'])
  })

  it('same facts with a running step: no change, no log, no chat', async () => {
    const bot = goalBot()
    const ctx = {}
    await decide(bot, ctx)
    lines.length = 0
    bot.chats.length = 0
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'gather')
    assert.deepEqual(goalLines(), [])
    assert.deepEqual(bot.chats, [])
  })

  it('gohome keeps the step after stepping inside (stay must not preempt close)', async () => {
    const bot = goalBot({ timeOfDay: 15000, at: pos(11, 64, 21) })
    const ctx = {
      step: 'gohome',
      stepStatus: 'running',
      gohome: { phase: 'enter', stalls: 0, fails: 0, lastPos: null, lastToggle: 0 },
      goalText: 'stale',
      home: { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } },
    }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'gohome')
    assert.equal(ctx.step, 'gohome')
    assert.deepEqual(goalLines(), [])
    assert.deepEqual(bot.chats, [])
  })

  it('stay keeps the step after stepping out on a morning exit', async () => {
    const bot = goalBot({ timeOfDay: 1000, at: pos(11, 64, 19) })
    const ctx = {
      step: 'stay',
      stepStatus: 'running',
      stay: { phase: 'exit', stalls: 0, fails: 0, lastPos: null, lastToggle: 0 },
      goalText: 'stale',
      home: { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } },
    }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'stay')
    assert.deepEqual(goalLines(), [])
  })

  it('day decide clears a leftover shelter flag', async () => {
    // Revmux 01-review loop+goal-3: a sticky gohome finishing after sunrise
    // leaves inShelter true with no stay step to clear it.
    const bot = goalBot({ timeOfDay: 1000 })
    const ctx = { inShelter: true }
    await decide(bot, ctx)
    assert.equal(ctx.inShelter, false)
  })
  it('re-armed gohome survives the inside transition (stale failed status)', async () => {
    // Revmux 03-review: with a stale failed status decide early-returns and
    // dispatches gohome; the re-arm restores 'running' so the sticky guard
    // holds the phase machine through enter->close instead of handing stay
    // the step the tick the bot steps inside.
    const house = { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } }
    const bot = goalBot({ timeOfDay: 15000, at: pos(11, 64, 19) }) // outside the door
    const ctx = {
      step: 'gohome',
      stepStatus: 'failed:cannot-reach-home',
      gohome: { phase: 'failed', stalls: 0, fails: 3, lastPos: null, lastToggle: 0, legIdx: 0, legTicks: 0 },
      home: house,
    }
    ctx.goalText = goalText(goalFacts(bot, ctx))
    ctx.askedKey = `${ctx.goalText}\n${ctx.stepStatus}` // same facts: decide early-returns
    const r1 = await decide(bot, ctx)
    assert.equal(r1.action, 'gohome')
    home.gohome(bot, ctx) // re-arm: walk arrived at the door, enter leg runs, status restored
    assert.equal(ctx.gohome.phase, 'enter')
    assert.equal(ctx.stepStatus, 'running')
    bot.entity.position = pos(11, 64, 21) // physics carries the bot inside
    const r2 = await decide(bot, ctx)
    assert.equal(r2.action, 'gohome') // sticky holds; stay must not preempt close
    assert.deepEqual(goalLines(), [])
  })
  it('finished night phase re-arms choice (gohome done inside at night -> stay)', async () => {
    const bot = goalBot({ timeOfDay: 15000, at: pos(11, 64, 21) })
    const ctx = {
      step: 'gohome',
      stepStatus: 'done',
      gohome: { phase: 'done', stalls: 0, fails: 0, lastPos: null, lastToggle: 0 },
      home: { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } },
    }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'stay')
  })

  it('rw4.16: a day-done gohome re-picks instead of restarting every tick', async () => {
    // Prod 2026-10-06: inside, door shut, day, health low — a finished
    // gohome restarted every tick and chatted 'home for the night' 434
    // times in 7 min. The askedKey shortcut re-issued the finished step
    // without a feasibility check; gohome is self-advancing (never
    // held), so nothing broke the loop.
    const bot = goalBot({ timeOfDay: 6000, at: pos(11, 64, 21.5) })
    bot.health = 4
    bot.blockAt = () => ({ name: 'oak_door', getProperties: () => ({ open: false }) })
    const ctx = {
      step: 'gohome',
      stepStatus: 'done',
      gohome: { phase: 'done', stalls: 0, fails: 0, lastPos: null, lastToggle: 0 },
      home: { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } },
    }
    const text = goalText(goalFacts(bot, ctx), ctx.home)
    ctx.goalText = text
    ctx.askedKey = `${text}\ndone` // stale match: the prod loop shape
    let gohomePicks = 0
    for (let i = 0; i < 30; i++) {
      const r = await decide(bot, ctx)
      if (r.action === 'gohome') {
        gohomePicks++
        home.gohome(bot, ctx) // the tick dispatches the re-issued step
      }
    }
    assert.equal(gohomePicks, 0, 'a day-done gohome is never re-issued')
    assert.deepEqual(bot.chats.filter((m) => m === 'home for the night'), [], 'no arrival spam by day')
  })

  it('verifier P2 #311: day reset while inside arms the wall guard', async () => {
    // Dawn with fight persisting: decide clears inShelter and the next tick
    // may dispatch work or fight from inside — without the exclusion A*
    // digs through our own walls (only build/light install it, never adopt).
    const bot = goalBot({ timeOfDay: 6000, at: pos(11, 64, 21.5) })
    bot.registry = { blocksByName: { oak_planks: { id: 5 }, oak_door: { id: 6 } } }
    bot.pathfinder = { movements: { exclusionAreasBreak: [] } }
    const ctx = {
      step: 'gohome',
      stepStatus: 'done',
      gohome: { phase: 'done', stalls: 0, fails: 0, lastPos: null, lastToggle: 0 },
      inShelter: true,
      home: { site: pos(10, 64, 20), built: true, interior: { min: { x: 11, y: 64, z: 21 }, max: { x: 12, y: 65, z: 22 } } },
    }
    const r = await decide(bot, ctx)
    assert.equal(ctx.inShelter, false)
    assert.equal(bot.pathfinder.movements.exclusionAreasBreak.length, 1, 'the wall guard is installed')
    assert.equal(typeof ctx.buildGuardFn, 'function')
    assert.notEqual(r.action, 'gohome', 'the day re-picks instead of re-issuing')
  })

  it('done step re-decides (logs only on change)', async () => {
    // h9z: a same-text done now holds its step (see the done-hold test), so
    // the silent-restart path runs through an exempt step — explore re-picks
    // while craft's recorded hold keeps the FSM off the higher rung.
    const items = []
    for (let i = 0; i < 14; i++) items.push({ name: 'oak_log', count: 1 })
    const bot = goalBot({ items })
    const ctx = {
      home: { built: true, chest: { x: 5, y: 64, z: 1 } },
      gear: { saidNeed: 'want-ore' },
      step: 'explore',
      stepStatus: 'done',
    }
    ctx.goalText = goalText(goalFacts(bot, ctx)) // same facts
    ctx.askedKey = 'stale'
    const bp = { x: 0, y: 64, z: 0 }
    ctx.stepFail = {
      craft: { status: 'failed:x', text: ctx.goalText, pos: bp },
      gear: { status: 'failed:x', text: ctx.goalText, pos: bp }, // ready rung held too: explore is the re-pick
    }
    lines.length = 0
    bot.chats.length = 0
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'explore')
    assert.equal(ctx.stepStatus, 'running')
    assert.deepEqual(goalLines(), []) // same step again: silent restart
    assert.deepEqual(bot.chats, [])
  })

  it('failed step moves on (atl.4)', async () => {
    // Re-picking the just-failed step with an unchanged situation was the
    // gather livelock: the guard routes away — to explore for new ground
    // (a daytime rest-only menu with the house unbuilt is a dead end).
    const bot = goalBot()
    const ctx = {}
    await decide(bot, ctx)
    ctx.stepStatus = 'failed:no-trees'
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'explore')
    assert.equal(ctx.stepStatus, 'running')
  })

  it('changed facts re-decide', async () => {
    const bot = goalBot()
    const ctx = {}
    await decide(bot, ctx)
    bot._items = undefined
    bot.inventory = { items: () => [{ name: 'oak_log', count: 3 }] } // logs 0 -> 3
    lines.length = 0
    const pick = ctx.stepPick
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'gather') // craft feasible but unregistered: gather runs now that rw4.2 registered it
    // vmzq.4 commitment: the move keeps the FSM answer, so the running
    // gather is held (no re-pick), the moved text remembered once.
    assert.equal(ctx.stepPick, pick)
    assert.ok(ctx.heldText.includes('logs=few'))
    assert.ok(ctx.goalText.includes('logs=none'))
  })

  it('table in inventory does not unlock craft: build lays it', async () => {
    // A door recipe requires the table block, so craft stays out — but with
    // build registered (rw4.4) the full kit defaults a site at spawn and
    // builds instead of resting.
    // Geared (atl.6): a tool-less kit with a table would rearm first.
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 58 }, { name: 'crafting_table', count: 1 },
      { name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }] })
    const r = await decide(bot, {})
    assert.equal(r.action, 'build')
  })

  it('a standing unclaimed table unlocks craft when the house needs a door', async () => {
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 6 }] })
    const home = { site: pos(0, 64, 0), v: 1 }
    bot.blockAt = (p) => ({ name: p.x === 4 && p.y === 64 && p.z === 1 ? 'crafting_table' : 'air' })
    const r = await decide(bot, { home })
    assert.equal(r.action, 'craft')
  })

  it('placed table with door done gathers on (table clause needs no table)', async () => {
    // 10 planks are short of the 48 budget, so gather (not rest) is correct
    // here — but never craft: with the door done only the table clause could
    // fire, and the placed table guards it. Deleting the guard picks craft.
    // Geared (atl.6): a tool-less kit with a placed table would rearm first.
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 10 }, { name: 'oak_door', count: 1 },
      { name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }] })
    const r = await decide(bot, { home: { table: pos(2, 64, 0) } })
    assert.equal(r.action, 'gather')
  })

  it('mixed planks from outside gather on (recipes cannot mix woods)', async () => {
    // 2+2 needs more material, so gather (not rest) is correct — but never
    // craft: total-planks clauses would fire on the mixed 4. Deleting the
    // per-wood counts picks craft into a done-forever loop.
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 2 }, { name: 'birch_planks', count: 2 }] })
    const r = await decide(bot, {})
    assert.equal(r.action, 'gather')
  })

  it('full kit on a build site runs build', async () => {
    // Build joined in rw4.4 and is registered: a full kit on a build site
    // is feasible AND runs (craft and gather both correctly stay out).
    // Geared (atl.6): a tool-less kit with a placed table would rearm first.
    const bot = goalBot({ items: [
      { name: 'oak_planks', count: 48 },
      { name: 'crafting_table', count: 1 },
      { name: 'oak_door', count: 1 },
      { name: 'stone_sword', count: 1 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'dirt', count: 32 },
    ] })
    const r = await decide(bot, { home: { table: pos(2, 64, 0) } })
    assert.equal(r.action, 'build')
  })

  it('chooseStep single feasible step: only-option, brain not asked', async () => {
    // (a) only-option: full kit, no site — rest is the only registered step.
    // The brain explodes if consulted: source must be only-option, not goal-fsm.
    const bot = goalBot({ items: [
      { name: 'oak_planks', count: 48 },
      { name: 'crafting_table', count: 1 },
      { name: 'oak_door', count: 1 },
    ] })
    const facts = goalFacts(bot, {})
    const boom = { source: 'laya', ask: async () => { throw new Error('asked with one option') } }
    const r = await chooseStep(boom, facts, ['rest'])
    assert.deepEqual(r, { step: 'rest', source: 'only-option', fsm: 'rest', model: null })
  })

  it('chooseStep night stay/gohome is a rule: the model is not asked (bhz2)', async () => {
    const boom = { source: 'jev', ask: async () => { throw new Error('asked at night') } }
    const base = { logs: 20, planks: 50, maxPlanks: 50, table: 1, door: 1, home: 'built', tablePlaced: true, health: 20, food: 20 }
    const inside = await chooseStep(boom, { ...base, time: 'night', inside: 'yes' }, ['stay', 'gather', 'explore', 'rest'])
    assert.deepEqual(inside, { step: 'stay', source: 'night-rule', fsm: 'stay', model: null })
    const out = await chooseStep(boom, { ...base, time: 'dusk', inside: 'no' }, ['gohome', 'gather', 'explore', 'rest'])
    assert.deepEqual(out, { step: 'gohome', source: 'night-rule', fsm: 'gohome', model: null })
  })

  it('chooseStep model answer flows through; disagreement logged on fsm split', async () => {
    // (b) craft answered by laya on a craft menu (fsm agrees here: craft tops
    // the order, so agreement is the honest expectation)...
    const facts = { time: 'day', logs: 0, planks: 5, maxPlanks: 5, table: 0, door: 0, home: 'none', tablePlaced: false, inside: 'no', health: 20, food: 20 }
    const laya = { source: 'laya', ask: async () => 'craft' }
    const r = await chooseStep(laya, facts, ['craft', 'gather', 'rest'])
    assert.equal(r.step, 'craft')
    assert.equal(r.source, 'laya')
    assert.equal(r.fsm, 'craft')
    // Round-2 minor: the home must reach the asked text, or a v1-sized kit
    // silently reports planks=few to laya again (the body-2 regression).
    const seen = {}
    const spy = { source: 'laya', ask: async (q) => { seen.state = q && q.state; return 'rest' } }
    const v1facts = { ...facts, logs: 0, planks: 50, maxPlanks: 50, table: 1, door: 1, home: 'site' }
    await chooseStep(spy, v1facts, ['craft', 'gather', 'rest'], { site: pos(6, 64, 0), v: 1 })
    assert.ok(String(seen.state).includes('planks=enough'), 'v1 home: asked text reads enough')
    await chooseStep(spy, v1facts, ['craft', 'gather', 'rest'])
    assert.ok(String(seen.state).includes('planks=few'), 'no home: asked text reads few')
    // ...while a rest answer against a gather fsm is the disagreement case:
    // STEP_ORDER ranks craft above gather, so no menu can pair a craft answer
    // with a gather fsm — the machinery is proven on rest-vs-gather instead.
    // hg8: laya is no longer asked a [work, rest] pair (shaped to only-option
    // without asking), so the disagreement machinery is proven on a jev brain.
    const errLines = []
    const origErr = console.error
    console.error = (l) => { errLines.push(String(l)) }
    try {
      const r2 = await chooseStep(laya, { ...facts, logs: 0, planks: 0, maxPlanks: 0 }, ['gather', 'rest'])
      const jevRest = { source: 'jev', ask: async () => 'rest' }
      const r3 = await chooseStep(jevRest, { ...facts, logs: 0, planks: 0, maxPlanks: 0 }, ['gather', 'rest'])
      assert.deepEqual(r2, { step: 'gather', source: 'only-option', fsm: 'gather', model: null }) // shaped: not asked
      assert.equal(r3.step, 'rest')
      assert.equal(r3.source, 'jev')
      assert.ok(errLines.some((l) => l.includes('goal disagree') && l.includes('model=rest') && l.includes('fsm=gather') && l.includes('menu=gather,rest')),
        `disagreement logged, got: ${errLines.join(' | ')}`)
    } finally {
      console.error = origErr
    }
  })

  it('chooseStep hg8 shaping: laya pair [work, rest] answers work unasked; jev and chains still ask', async () => {
    // The rest-poison fix: prod laya answered rest on 761/761 pair choices.
    const facts = { time: 'day', logs: 0, planks: 0, maxPlanks: 0, table: 0, door: 0, home: 'none', tablePlaced: false, inside: 'no', health: 20, food: 20 }
    const boom = { source: 'laya', ask: async () => { throw new Error('shaped pair must not ask') } }
    const r = await chooseStep(boom, facts, ['forage', 'rest'])
    assert.deepEqual(r, { step: 'forage', source: 'only-option', fsm: 'forage', model: null })
    // A lone rest still rests (the true nothing-fits case).
    const r2 = await chooseStep(boom, facts, ['rest'])
    assert.deepEqual(r2, { step: 'rest', source: 'only-option', fsm: 'rest', model: null })
    // Chains (>2) keep the full menu for laya: rest last, first-yes-wins.
    let askedMenu = null
    const chain = { source: 'laya', ask: async ({ criteria }) => { askedMenu = Object.keys(criteria); return 'forage' } }
    const r3 = await chooseStep(chain, facts, ['forage', 'explore', 'rest'])
    assert.equal(r3.step, 'forage')
    assert.equal(r3.source, 'laya')
    assert.deepEqual(askedMenu, ['forage', 'explore', 'rest'])
    // JEV is exempt from shaping: pairs are asked in full.
    let jevAsked = null
    const jev = { source: 'jev', ask: async ({ criteria }) => { jevAsked = Object.keys(criteria); return 'rest' } }
    const errLines = []
    const origErr = console.error
    console.error = (l) => { errLines.push(String(l)) }
    try {
      const r4 = await chooseStep(jev, facts, ['forage', 'rest'])
      assert.equal(r4.step, 'rest')
      assert.equal(r4.source, 'jev')
      assert.deepEqual(jevAsked, ['forage', 'rest'])
    } finally {
      console.error = origErr
    }
  })

  it('chooseStep timeout falls back to fsm with escalation counted', async () => {
    // (c) timeout: the FSM step runs, source is fsm-fallback. hg8: a laya
    // [work, rest] pair is shaped (never asked), so the fallback path is
    // proven on a 3-menu, where laya is still consulted.
    const facts = { time: 'day', logs: 0, planks: 0, maxPlanks: 0, table: 0, door: 0, home: 'none', tablePlaced: false, inside: 'no', health: 20, food: 20 }
    const slow = { source: 'laya', ask: async () => { const e = new Error('slow'); e.name = 'TimeoutError'; throw e } }
    const r = await chooseStep(slow, facts, ['gather', 'explore', 'rest'])
    assert.deepEqual(r, { step: 'gather', source: 'fsm-fallback', fsm: 'gather', model: 'laya' })
    const metrics = require('../src/metrics')
    const text = await metrics.client.register.metrics()
    assert.match(text, /idkcraft_bot_escalation_total\{from="laya",to="fsm",reason="timeout"\} [1-9]/)
  })

  it('decide asks once per decision point, not per tick', async () => {
    // (e) same goalText + running step: ask is not called again. Deleting the
    // change gate (ask every tick) fails this test. hg8: the menu here is a
    // [gather, rest] pair, which laya answers unasked — the jev brain keeps
    // the ask alive so the gate is still what is proven.
    const bot = goalBot()
    const brain = { source: 'jev', calls: 0, ask: async function () { this.calls++; return 'gather' } }
    const ctx = { brain }
    await decide(bot, ctx)
    assert.equal(brain.calls, 1)
    await decide(bot, ctx)
    await decide(bot, ctx)
    assert.equal(brain.calls, 1, 'no re-ask without a decision point')
  })

  it('goal metrics count the model choice', async () => {
    // (f) goal_steps_total, goal_step gauge, goal_choice_duration. hg8: the
    // menu here is a [gather, rest] pair, which laya answers unasked — the
    // jev brain keeps a real model choice so the metrics still count one.
    const bot = goalBot()
    const brain = { source: 'jev', ask: async () => 'gather' }
    await decide(bot, { brain })
    const metrics = require('../src/metrics')
    const text = await metrics.client.register.metrics()
    assert.match(text, /idkcraft_bot_goal_steps_total\{step="gather",source="jev"\} [1-9]/)
    assert.match(text, /idkcraft_bot_goal_step\{step="gather"\} 1/)
    assert.match(text, /idkcraft_bot_goal_choice_duration_seconds_count\{source="jev"\} [1-9]/)
  })

  it('full load hands gather to craft', async () => {
    // craft joined in rw4.3; build joins in rw4.4. Over a full load
    // (15 logs = 60 plank-equivalent over the 58 budget) gather is done
    // and craft — now registered — runs instead of rest.
    const bot = goalBot({ items: [{ name: 'oak_log', count: 15 }] })
    const r = await decide(bot, {})
    assert.equal(r.action, 'craft')
  })
})

describe('decide failed-step dedup (revmux 01 major)', () => {
  it('a step that fails again with unchanged facts asks once', async () => {
    // atl.4: the failed step leaves the menu; the repeat re-decides over
    // [explore, rest] (the daytime rest-only fallback) with one ask;
    // further ticks reuse the choice.
    // Deleting the (text, status) gate (ask every tick) still fails this
    // test: a fresh multi-option point would ask on every tick. hg8: jev
    // brain — the first menu is a [gather, rest] pair laya answers unasked.
    const bot = goalBot()
    const brain = { source: 'jev', calls: 0, ask: async function () { this.calls++; return 'gather' } }
    const ctx = { brain }
    await decide(bot, ctx)
    assert.equal(brain.calls, 1)
    ctx.stepStatus = 'failed:no-trees' // behaviour re-runs, fails identically
    await decide(bot, ctx)
    assert.equal(brain.calls, 2, 'repeat failure re-decides once over the new menu')
    assert.notEqual(ctx.step, 'gather')
    const step = ctx.step
    await decide(bot, ctx)
    await decide(bot, ctx)
    assert.equal(brain.calls, 2, 'further ticks reuse the choice')
    assert.equal(ctx.step, step)
  })
})
describe('atl.6 menu: equip rearms the starter kit before build', () => {
  const F = (name, facts, bot, ctx) => MENU[name].feasible(facts, bot, ctx)
  const kit = (items) => goalBot({ items })
  it('facts read sword, pickaxe, sticks, cobble and scaffold', () => {
    const facts = goalFacts(kit([
      { name: 'stone_sword', count: 1 }, { name: 'wooden_pickaxe', count: 1 },
      { name: 'stick', count: 4 }, { name: 'cobblestone', count: 10 }, { name: 'dirt', count: 5 },
    ]), {})
    assert.equal(facts.sword, 1)
    assert.equal(facts.pickaxe, 1)
    assert.equal(facts.sticks, 4)
    assert.equal(facts.cobble, 10)
    assert.equal(facts.scaffold, 15)
  })
  it('no sword + planks + table: feasible', () => {
    const bot = kit([{ name: 'oak_planks', count: 5 }, { name: 'crafting_table', count: 1 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), true)
  })
  it('logs count as material, placed table counts as access', () => {
    const bot = kit([{ name: 'oak_log', count: 3 }])
    const ctx = { home: { table: pos(2, 64, 0) } }
    assert.equal(F('equip', goalFacts(bot, ctx), bot, ctx), true)
  })
  it('cobble + sticks + table: feasible (stone path)', () => {
    const bot = kit([{ name: 'cobblestone', count: 4 }, { name: 'stick', count: 2 }, { name: 'crafting_table', count: 1 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), true)
  })
  it('geared kit with blocks: infeasible', () => {
    const bot = kit([{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), false)
  })
  it('no materials: infeasible, no eternal loop (atl.4)', () => {
    const bot = kit([{ name: 'crafting_table', count: 1 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), false)
  })
  it('no table anywhere: infeasible', () => {
    const bot = kit([{ name: 'oak_planks', count: 5 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), false)
  })
  it('geared but low on blocks: feasible (dig phase needs no table)', () => {
    const bot = kit([{ name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 5 }])
    assert.equal(F('equip', goalFacts(bot, {}), bot, {}), true)
  })
  it('blocks alone never preempt early gather: fresh bot chops first', () => {
    // No tools, no table, nothing to arm with: equip stays out even though
    // scaffold is 0, so gather (not dirt-digging) owns the fresh bot.
    const bot = kit([{ name: 'oak_log', count: 3 }])
    const facts = goalFacts(bot, {})
    assert.equal(F('equip', facts, bot, {}), false)
    assert.equal(F('gather', facts, bot, {}), true)
  })
  it('fsm ranks equip after craft, before build and gather', () => {
    // Tool-less full load with a placed table: craft (batch) tops equip.
    const bot = kit([{ name: 'oak_log', count: 14 }])
    const ctx = { home: { site: pos(10, 64, 10), table: pos(12, 64, 10) } }
    const facts = goalFacts(bot, ctx)
    const names = STEP_ORDER.filter((n) => {
      try { return MENU[n].feasible(facts, bot, ctx) } catch (_) { return false }
    })
    assert.ok(names.includes('craft') && names.includes('equip'))
    assert.equal(goalFsm(facts, names), 'craft')
    // Same kit once crafted (planks + door, no batch logs): equip is feasible
    // and outranks build and gather in the order (build needs a scannable
    // world, so rank is pinned directly).
    const bot2 = kit([{ name: 'oak_planks', count: 48 }, { name: 'oak_door', count: 1 }])
    const facts2 = goalFacts(bot2, ctx)
    assert.equal(MENU.equip.feasible(facts2, bot2, ctx), true)
    assert.equal(goalFsm(facts2, ['equip', 'build', 'gather', 'rest']), 'equip')
  })
  it('decide rearms a tool-less kit before building', async () => {
    const bot = kit([{ name: 'oak_planks', count: 48 }, { name: 'oak_door', count: 1 }])
    const r = await decide(bot, { home: { table: pos(2, 64, 0) } })
    assert.equal(r.action, 'equip')
  })
  it('claimed station counts as placed: craft stops rebuilding tables', () => {
    // atl.6 ping-pong: equip places the inventory table, craft must not
    // rebuild another from planks while it stands. 5 planks isolate the
    // table clause (6+ would legitimately fire the door clause instead).
    const bot = kit([{ name: 'oak_planks', count: 5 }])
    assert.equal(goalFacts(bot, {}).tablePlaced, false)
    assert.equal(MENU.craft.feasible(goalFacts(bot, {}), bot, {}), true)
    const claimed = { home: null, claimedTable: { x: 1, y: 64, z: 0 } }
    assert.equal(goalFacts(bot, claimed).tablePlaced, true)
    assert.equal(MENU.craft.feasible(goalFacts(bot, claimed), bot, claimed), false)
  })
  it('criterion is a short clause', () => {
    assert.ok(STEP_CRITERIA.equip.includes('blocks is low'))
  })
  it('equip reasons mirror the feasible gates branch for branch', () => {
    const bot = goalBot({})
    const F = (facts) => stepWhy('equip', { sword: 0, pickaxe: 0, sticks: 0, planks: 0, logs: 0, cobble: 0, scaffold: 0, table: 0, tablePlaced: false, ...facts }, bot, {}, 'text')
    assert.equal(F({ sword: 1, pickaxe: 1, scaffold: 32 }), 'equip: kit complete')
    assert.equal(F({}), 'equip: no materials')
    assert.equal(F({ planks: 5 }), 'equip: no table')
    assert.equal(F({ planks: 5, table: 1 }), null) // feasible: no reason line
    // Revmux round-1: a lone stick, 2 planks or 1 log pass no tool — refuse.
    assert.equal(F({ sticks: 1 }), 'equip: no materials')
    assert.equal(F({ planks: 2 }), 'equip: no materials')
    assert.equal(F({ logs: 1 }), 'equip: no materials')
    assert.equal(F({ cobble: 3 }), 'equip: no materials') // rock without sticks
  })
  it('fresh equip picks start with fresh run counters', async () => {
    // Revmux round-1: stall patience spent by an earlier run must not fail
    // the new pick on its first tick. Station claims live outside ctx.equip.
    const bot = kit([{ name: 'oak_planks', count: 48 }, { name: 'oak_door', count: 1 }])
    const ctx = {
      home: { table: pos(2, 64, 0) }, step: 'rest', stepStatus: 'done', goalText: 'old',
      equip: { digs: 64, walkWaits: 20, made: { x: 1 } }, claimedTable: { x: 9, y: 64, z: 9 },
    }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'equip')
    assert.deepEqual(ctx.equip, {})
    assert.deepEqual(ctx.claimedTable, { x: 9, y: 64, z: 9 })
  })
  it('in-flight craft windows hold the step across changed facts', async () => {
    // Live 26.1: a table placement flips the facts before the sword craft
    // lands — re-deciding mid-click corrupts the window cursor. While the
    // async op runs the step sticks; completion re-arms choice as usual.
    const bot = kit([{ name: 'oak_planks', count: 48 }, { name: 'oak_door', count: 1 }])
    const ctx = { home: { table: pos(2, 64, 0) }, step: 'equip', stepStatus: 'running', goalText: 'old', equipInFlight: true }
    const r = await decide(bot, ctx)
    assert.deepEqual(r, { action: 'equip', sprint: false, source: 'goal-fsm' })
    const ctx2 = { home: { table: pos(2, 64, 0) }, step: 'craft', stepStatus: 'running', goalText: 'old', craftInFlight: true }
    const r2 = await decide(bot, ctx2)
    assert.deepEqual(r2, { action: 'craft', sprint: false, source: 'goal-fsm' })
    const ctx3 = { home: { table: pos(2, 64, 0) }, step: 'stockpile', stepStatus: 'running', goalText: 'old', stockpileInFlight: true }
    const r3 = await decide(bot, ctx3)
    assert.deepEqual(r3, { action: 'stockpile', sprint: false, source: 'goal-fsm' })
  })
})

describe('atl.7 rest explains itself', () => {
  function siteHome() {
    return { site: { x: 0, y: 64, z: 0 }, table: { x: 4, y: 64, z: 1 }, built: false }
  }
  function ladenBot() {
    // Geared (atl.6): a tool-less kit with a placed table would rearm first.
    return goalBot({ items: [{ name: 'oak_planks', count: 56 }, { name: 'oak_door', count: 1 },
      { name: 'stone_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: 32 }] })
  }
  const ALL_OUT = [
    'stay: daytime',
    'gohome: daytime',
    'craft: nothing to craft',
    'equip: kit complete',
    'build: need table/door item',
    'gather: load full',
    'deliver: nothing waiting',
    'forage: nothing known nearby',
    'explore: ready', // the fallback offers it; the model declined
  ]
  it('FSM rest chats every infeasible step with its reason', async () => {
    const bot = ladenBot()
    // Model-chosen rest: the FSM explores here (daytime rest-only fallback).
    const ctx = { step: '', stepStatus: null, goalText: null, home: siteHome(), brain: { source: 'jev', ask: async () => 'rest' } }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'rest')
    assert.ok(bot.chats.includes('now resting'), `chats: ${bot.chats}`)
    // The reasons stay on ctx.restWhy (status/log), not in chat.
    for (const frag of ALL_OUT) assert.ok(ctx.restWhy.includes(frag), `missing ${frag} in: ${ctx.restWhy}`)
  })
  it('FSM: the rest-only daytime menu with an unbuilt house explores', async () => {
    const r = await decide(ladenBot(), { step: '', stepStatus: null, goalText: null, home: siteHome() })
    assert.equal(r.action, 'explore')
  })
  it('rest repeats stay silent but refresh the stored reason', async () => {
    const bot = ladenBot()
    const ctx = { step: '', stepStatus: null, goalText: null, home: siteHome(), brain: { source: 'jev', ask: async () => 'rest' } }
    await decide(bot, ctx)
    const n = bot.chats.length
    assert.ok(n > 0)
    await decide(bot, ctx)
    assert.equal(bot.chats.length, n)
    assert.ok(ctx.restWhy && ctx.restWhy.includes('gather: load full'))
  })
  it('model-chosen rest skips the feasible steps', async () => {
    // hg8: the menu here is an [explore, rest] pair, which a laya-like brain
    // answers unasked — the jev brain keeps rest askable for the ready test.
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 56 }, { name: 'crafting_table', count: 1 }, { name: 'oak_door', count: 1 }] })
    const brain = { source: 'jev', ask: async () => 'rest' }
    const ctx = { step: '', stepStatus: null, goalText: null, home: { site: { x: 6, y: 64, z: 0 }, built: true }, brain }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'rest')
    // woodstarve: built-home gather is capped by stock, not vetoed
    assert.ok(ctx.restWhy.includes('gather: stock full'), `why: ${ctx.restWhy}`)
    assert.ok(ctx.restWhy.includes('explore: ready'), `declined ready step marked: ${ctx.restWhy}`)
    assert.ok(bot.chats.includes('now resting'), `chats: ${bot.chats}`)
  })
  it('held steps report the hold, not the facts', async () => {
    const bot = ladenBot()
    const facts = goalFacts(bot, { home: siteHome() })
    const ctx = { gather: { final: 'failed:unreachable', atLogs: facts.logs } }
    const why = restWhy(facts, bot, ctx, ['rest'])
    assert.ok(why.includes('gather holds after failure'), `why: ${why}`)
    assert.ok(!why.includes('gather: load full'), `no stale facts wording: ${why}`)
  })
  it('restWhy upto phrases only the higher-priority steps (gwvg)', () => {
    const bot = ladenBot()
    const facts = goalFacts(bot, { home: siteHome() })
    const ctx = {}
    const full = restWhy(facts, bot, ctx, ['rest'])
    assert.equal(restWhy(facts, bot, ctx, ['rest'], 'rest'), full, 'rest reads byte-identical')
    const upto = restWhy(facts, bot, ctx, ['rest'], 'craft')
    assert.ok(upto.includes('stay:'), `higher step kept: ${upto}`)
    assert.ok(!upto.includes('gather'), `lower step dropped: ${upto}`)
    assert.ok(!upto.includes('explore'), `lower step dropped: ${upto}`)
  })
  it('leaving rest clears the stored reason', async () => {
    const bot = goalBot({}) // empty hands: gather is feasible again
    const ctx = { step: 'rest', stepStatus: 'running', goalText: null, restWhy: 'old', home: null }
    const r = await decide(bot, ctx)
    assert.equal(r.action, 'gather')
    assert.equal(ctx.restWhy, null)
  })
})

describe('xoj stepWhy mirrors the next-cell item gate', () => {
  const day = { time: 'day', logs: 0, home: 'site', tablePlaced: false, inside: 'no' }
  it('fresh site, table held, planks short: the batch is the reason, not the door', () => {
    const bot = goalBot() // no blockAt: every cell reads missing, next is the table
    const ctx = { home: siteFor(flatBot(), pos(0, 64, 0)) }
    const facts = { ...day, planks: 5, maxPlanks: 5, table: 1, door: 0 }
    assert.equal(MENU.build.feasible(facts, bot, ctx), false)
    assert.equal(stepWhy('build', facts, bot, ctx, ''), 'build: need 16 planks, have 5')
  })
  it('door cell next, door missing: the item is the reason', () => {
    const home = siteFor(flatBot(), pos(0, 64, 0))
    const bot = goalBot()
    bot.blockAt = (p) => {
      const dx = Math.floor(p.x) - home.site.x
      const dy = Math.floor(p.y) - home.site.y
      const dz = Math.floor(p.z) - home.site.z
      if (dx === 1 && dy === 0 && dz === 0) return { name: 'air' } // the door cell
      if (dx === 4 && dy === 0 && dz === 1) return { name: 'crafting_table' }
      return { name: 'oak_planks' }
    }
    const ctx = { home }
    const facts = { ...day, planks: 45, maxPlanks: 45, table: 0, door: 0, tablePlaced: true }
    assert.equal(MENU.build.feasible(facts, bot, ctx), false)
    assert.equal(stepWhy('build', facts, bot, ctx, ''), 'build: need table/door item')
  })
})

describe('neuc.41 the house table cell outranks a roadside station', () => {
  const day = { time: 'day', logs: 0, home: 'site', inside: 'no' }
  it('owed table cell: craft is feasible despite the claim; stood or unloaded: unchanged', () => {
    const home = siteFor(flatBot(), pos(0, 64, 0))
    const t = { x: home.site.x + 5, y: home.site.y, z: home.site.z + 1 } // v2 table cell
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 113 }, { name: 'oak_door', count: 1 }] })
    const ctx = { home, claimedTable: pos(40, 64, 40) }
    // neuc.65.6.1: the doorstep row is laid first, so it stands here for the table gate to be next
    const doorstep = (p) => Math.floor(p.y) === home.site.y - 1 && Math.floor(p.z) === home.site.z - 1 &&
      Math.floor(p.x) >= home.site.x + 2 && Math.floor(p.x) <= home.site.x + 4
    bot.blockAt = (p) => ({ name: Math.floor(p.x) === 40 ? 'crafting_table' : doorstep(p) ? 'cobblestone' : 'air' })
    const f = goalFacts(bot, ctx)
    assert.equal(f.tablePlaced, true)
    assert.equal(f.tableOwed, true)
    assert.equal(MENU.craft.feasible(f, bot, ctx), true)
    assert.equal(MENU.build.feasible(f, bot, ctx), false) // the table cell gates build until the item exists
    bot.blockAt = (p) => ({ name: Math.floor(p.x) === 40 || (Math.floor(p.x) === t.x && Math.floor(p.z) === t.z && Math.floor(p.y) === t.y) ? 'crafting_table' : 'air' })
    assert.equal(goalFacts(bot, ctx).tableOwed, false)
    bot.blockAt = () => null
    assert.equal(goalFacts(bot, ctx).tableOwed, false)
    assert.equal(stepWhy('craft', { ...day, logs: 0, planks: 3, maxPlanks: 3, table: 0, door: 1, tablePlaced: true, tableOwed: true }, bot, ctx, ''),
      'craft: need 4 planks for the house table, have 3')
  })
})

describe('neuc.47 the table just laid in the house cell is a station before build claims it', () => {
  it('no table item, no home.table yet, table cell stands: no table craft', async () => {
    const home = siteFor(flatBot(), pos(0, 64, 0))
    const t = { x: home.site.x + 5, y: home.site.y, z: home.site.z + 1 } // v2 table cell
    const bot = goalBot({ items: [{ name: 'acacia_planks', count: 90 }, { name: 'acacia_door', count: 1 }] })
    const ctx = { home }
    const atT = (p) => Math.floor(p.x) === t.x && Math.floor(p.y) === t.y && Math.floor(p.z) === t.z
    bot.blockAt = (p) => ({ name: atT(p) ? 'crafting_table' : 'air' })
    const f = goalFacts(bot, ctx)
    assert.equal(f.table, 0)
    assert.equal(f.houseTable, true)
    assert.equal(f.tableOwed, false)
    assert.equal(MENU.craft.feasible(f, bot, ctx), false) // pre-fix: true, a second table from the kit planks
    assert.equal(stepWhy('craft', f, bot, ctx, ''), 'craft: nothing to craft')
    // table-bootstrap: no pickaxe, no table item, house table stands -> equip runs on it (was a craft/equip deadlock)
    assert.equal(MENU.equip.feasible({ ...f, pickaxe: 0, sword: 0, tablePlaced: false }, bot, ctx), true)
    bot.entity = { position: pos(t.x + 1, t.y, t.z) }
    bot.inventory = { items: () => [] }
    const got = await require('../src/behaviours/tablespot').tableFor(bot, ctx)
    assert.deepEqual([got.pos.x, got.pos.y, got.pos.z], [t.x, t.y, t.z])
    bot.blockAt = () => null // unloaded: no claim (unlike stationStanding)
    assert.equal(goalFacts(bot, ctx).houseTable, false)
  })
})

describe('castle residence workbench: a standing table at the castle table cell is a station', () => {
  it('stands -> equip feasible + tableFor resolves; air/unloaded -> no station', async () => {
    const residence = require('../src/residence')
    const home = residence.castleHome({ site: { x: 300, y: 110, z: -220 }, rot: 0, blueprintVersion: 3 })
    const t = residence.of(home).table(home)
    const bot = goalBot({ items: [{ name: 'oak_planks', count: 20 }] })
    const ctx = { home }
    const atT = (p) => Math.floor(p.x) === t.x && Math.floor(p.y) === t.y && Math.floor(p.z) === t.z
    bot.blockAt = (p) => ({ name: atT(p) ? 'crafting_table' : 'air' })
    const f = goalFacts(bot, ctx)
    assert.equal(f.houseTable, true)
    assert.equal(MENU.equip.feasible({ ...f, pickaxe: 0, sword: 0, tablePlaced: false }, bot, ctx), true)
    bot.entity = { position: pos(t.x + 1, t.y, t.z) }
    bot.inventory = { items: () => [] }
    const got = await require('../src/behaviours/tablespot').tableFor(bot, ctx)
    assert.deepEqual([got.pos.x, got.pos.y, got.pos.z], [t.x, t.y, t.z])
    bot.blockAt = () => ({ name: 'air' })
    const air = goalFacts(bot, ctx)
    assert.equal(air.houseTable, false)
    assert.equal(MENU.equip.feasible({ ...air, pickaxe: 0, sword: 0, tablePlaced: false }, bot, ctx), false)
    assert.equal(MENU.craft.feasible({ ...f, tablePlaced: false, door: 1 }, bot, ctx), false) // stands: no second table
    bot.blockAt = () => null
    assert.equal(goalFacts(bot, ctx).houseTable, false)
  })
})

describe('rest re-pick after failure (idkcraft-q0h round 2)', () => {
  it('empty menu re-picks rest: the hold paces episodes, not the menu', async () => {
    // Round-1 core-1: after rest fails as the only option, the arbiter
    // re-picks rest — the gave-up hold (not the menu) paces episodes there.
    const bot = goalBot({ items: [] })
    const facts = goalFacts(bot, {})
    const boom = { source: 'laya', ask: async () => { throw new Error('asked with no options') } }
    const r = await chooseStep(boom, facts, [])
    assert.deepEqual(r, { step: 'rest', source: 'only-option', fsm: 'rest', model: null })
  })
})

describe('stockpile menu (idkcraft-atl.14)', () => {
  const built = { time: 'day', home: 'built', haul: 'none', player: 'none', chest: 'no', chestTodo: 'place', surplus: 'no', chestParked: false }
  it('sits in STEP_ORDER right after deliver', () => {
    assert.equal(STEP_ORDER.indexOf('stockpile'), STEP_ORDER.indexOf('deliver') + 1)
  })
  it('feasible to place the chest, then only with surplus', () => {
    // h0lo.50: nothing to bank is never feasible (first-tick done, failed:idle loop).
    assert.equal(MENU.stockpile.feasible({ ...built }), false)
    assert.equal(MENU.stockpile.feasible({ ...built, surplus: 'yes' }), true)
    assert.equal(MENU.stockpile.feasible({ ...built, chestTodo: 'adopt', surplus: 'yes' }), true)
    assert.equal(MENU.stockpile.feasible({ ...built, chestTodo: 'none' }), false)
    assert.equal(MENU.stockpile.feasible({ ...built, chest: 'yes' }), false)
    assert.equal(MENU.stockpile.feasible({ ...built, chest: 'yes', surplus: 'yes' }), true)
  })
  it('banks the waiting haul with nobody online, yields it to deliver otherwise', () => {
    assert.equal(MENU.stockpile.feasible({ ...built, haul: 'waiting', player: 'none' }), true)
    assert.equal(MENU.stockpile.feasible({ ...built, haul: 'waiting', player: 'near' }), false)
    assert.equal(MENU.deliver.feasible({ haul: 'waiting', player: 'none' }), false)
    assert.equal(MENU.deliver.feasible({ haul: 'waiting', player: 'near' }), true)
  })
  it('yields to the unbuilt house and a fresh full park', () => {
    assert.equal(MENU.stockpile.feasible({ ...built, home: 'site' }), false)
    assert.equal(MENU.stockpile.feasible({ ...built, chest: 'yes', surplus: 'yes', chestParked: true }), false)
  })
  it('stepWhy mirrors the rule branch for branch', () => {
    const bot = goalBot()
    assert.equal(stepWhy('stockpile', { ...built, home: 'site' }, bot, {}, ''), 'stockpile: house not built yet')
    assert.equal(stepWhy('stockpile', { ...built, haul: 'waiting', player: 'near' }, bot, {}, ''), 'stockpile: haul waits for its player')
    assert.equal(stepWhy('stockpile', { ...built, chest: 'yes', surplus: 'yes', chestParked: true }, bot, {}, ''), 'stockpile: chest full')
    assert.equal(stepWhy('stockpile', { ...built, chest: 'yes' }, bot, {}, ''), 'stockpile: nothing to bank')
    assert.equal(stepWhy('stockpile', { ...built, chestTodo: 'none' }, bot, {}, ''), 'stockpile: no chest to adopt, nothing to place it with')
  })
  it('goalFacts reads chest, todo and batched surplus', () => {
    const bot = goalBot({ items: [{ name: 'oak_log', count: 20 }, { name: 'oak_planks', count: 3 }], at: pos(5, 64, 1) })
    const ctx = { home: { site: { x: 0, y: 64, z: 0 }, built: true, chest: null } }
    const f = goalFacts(bot, ctx)
    assert.equal(f.chest, 'no')
    assert.equal(f.chestTodo, 'none') // no blockAt: no adopt; 3 planks: no place
    assert.equal(f.surplus, 'yes') // 23 bankable past the 16 batch
    assert.equal(goalFacts(goalBot({ items: [{ name: 'oak_log', count: 15 }] }), ctx).surplus, 'no')
    ctx.home.chest = { x: 5, y: 64, z: 1 }
    assert.equal(goalFacts(bot, ctx).chest, 'yes')
    ctx.chestFull = true
    ctx.chestFullAt = Date.now() // fresh stamp parks
    assert.equal(goalFacts(bot, ctx).chestParked, true)
    ctx.chestFullAt = Date.now() - 11 * 60 * 1000 // stale stamp re-arms near home
    assert.equal(goalFacts(bot, ctx).chestParked, false)
    const far = goalBot({ items: [{ name: 'oak_log', count: 20 }], at: pos(200, 64, 200) })
    assert.equal(goalFacts(far, ctx).chestParked, true) // stale stamp still parks far away
    ctx.home.chest = null // a stale flag never parks an unadopted chest
    assert.equal(goalFacts(bot, ctx).chestParked, false)
    ctx.home.chest = { x: 5, y: 64, z: 1 }
    ctx.chestFull = false
    ctx.chestErrorAt = Date.now() // a blocked open seals like a full chest
    assert.equal(goalFacts(bot, ctx).chestParked, true)
    assert.equal(stepWhy('stockpile', { ...built, chest: 'yes', chestParked: true }, bot, ctx, ''), 'stockpile: chest would not open')
  })
  it('criteria names the step', () => {
    assert.match(STEP_CRITERIA.stockpile, /home chest/)
  })
})

describe('f3s step chat throttle', () => {
  const { chatStep } = require('../src/goal')
  function chatBot() {
    const chats = []
    return { chats, chat: (m) => { chats.push(String(m)) } }
  }
  it('first chat passes, rapid repeats suppressed, distinct lines pass', () => {
    const bot = chatBot()
    const ctx = {}
    assert.equal(chatStep(bot, ctx, 'next: foraging (goal-fsm)'), true)
    assert.equal(chatStep(bot, ctx, 'next: foraging (goal-fsm)'), false) // same line <10s
    assert.equal(chatStep(bot, ctx, 'next: exploring (goal-fsm)'), true) // distinct: news
    assert.equal(chatStep(bot, ctx, 'next: foraging (goal-fsm)'), false) // flip back <10s
    assert.deepEqual(bot.chats, ['next: foraging (goal-fsm)', 'next: exploring (goal-fsm)'])
  })
  it('stale stamps chat again', () => {
    const bot = chatBot()
    const ctx = { stepChat: { 'next: foraging (goal-fsm)': Date.now() - 11000 } }
    assert.equal(chatStep(bot, ctx, 'next: foraging (goal-fsm)'), true)
    assert.equal(bot.chats.length, 1)
  })
  it('fresh stamps stay silent', () => {
    const bot = chatBot()
    const ctx = { stepChat: { 'next: foraging (goal-fsm)': Date.now() - 5000 } }
    assert.equal(chatStep(bot, ctx, 'next: foraging (goal-fsm)'), false)
    assert.equal(bot.chats.length, 0)
  })
  it('survives frozen ctx and missing chat', () => {
    const bot = chatBot()
    assert.equal(chatStep(bot, Object.freeze({})), true) // stamp throws, chat sends
    assert.equal(chatStep({}, {}), true) // no bot.chat: still true, no throw
    assert.equal(chatStep(null, null, 'x'), true)
  })
})

describe('async furnace translation honesty (idkcraft-ipn.9)', () => {
  const gearHome = () => ({ site: pos(10, 64, 10), built: true, chest: { x: 5, y: 64, z: 1 } })
  const settled = (result) => ({ step: 'gear', stepStatus: 'done', brain: {}, home: gearHome(), furnace: { settled: true, result } })

  it('no-fuel with no known coal says none known', async () => {
    const bot = goalBot({ items: [{ name: 'stone_pickaxe', count: 1 }] })
    const ctx = settled('failed:no-fuel')
    await decide(bot, ctx)
    assert.equal(ctx.gear.saidNeed, 'want-coal')
    assert.ok(bot.chats.includes('need coal or planks, none known'), `chats: ${JSON.stringify(bot.chats)}`)
    assert.equal(ctx.furnace.result, null)
  })

  it('no-fuel with known diggable coal keeps the going-to-dig promise', async () => {
    const bot = goalBot({ items: [{ name: 'stone_pickaxe', count: 1 }] })
    const ctx = settled('failed:no-fuel')
    resources.noteSpots(ctx, [{ x: 60, y: 60, z: 0, name: 'coal_ore' }], 1000)
    await decide(bot, ctx)
    assert.equal(ctx.gear.saidNeed, 'want-coal')
    assert.ok(bot.chats.includes('need coal or planks, going to dig'), `chats: ${JSON.stringify(bot.chats)}`)
  })

  it('no-cobble keeps its line: stone is not a memory resource', async () => {
    const bot = goalBot({ items: [{ name: 'stone_pickaxe', count: 1 }] })
    const ctx = settled('failed:no-cobble')
    await decide(bot, ctx)
    assert.equal(ctx.gear.saidNeed, 'want-cobble')
    assert.ok(bot.chats.includes('need 8 cobble for the furnace, going to dig'), `chats: ${JSON.stringify(bot.chats)}`)
  })
})

describe('g0z.23: explore/forage veto while the castle is blocked', () => {
  const F = (name, facts, bot, ctx) => MENU[name].feasible(facts, bot, ctx)
  const day = { time: 'day', home: 'built', known: 'near', castle: 'blocked', health: 20 }
  it('forage and explore yield while castle=blocked by day', () => {
    assert.equal(F('forage', day, null, {}), false)
    assert.equal(F('explore', day, null, {}), false)
    assert.equal(stepWhy('explore', day, null, {}, ''), 'explore: castle blocked, waiting at the site')
    assert.equal(stepWhy('forage', day, null, {}, ''), 'forage: castle blocked, waiting at the site')
  })
  it('other castle words keep explore/forage (stone-none stays the wood-finding path)', () => {
    // stone-batch: forage already yields to the workable leg (castleGo);
    // the veto must not widen that to explore or to other words.
    assert.equal(F('explore', { ...day, castle: 'stone-batch' }, null, {}), true)
    assert.equal(F('forage', { ...day, castle: 'stone-batch' }, null, {}), false)
    for (const castle of ['stone-none', 'none']) {
      const facts = { ...day, castle }
      assert.equal(F('explore', facts, null, {}), true, castle)
      assert.equal(F('forage', facts, null, {}), true, castle)
    }
  })
  it('night explore feasibility unchanged while blocked', () => {
    assert.equal(F('explore', { ...day, time: 'night' }, null, {}), true)
  })
  it('follow-up: a full log load is kept while blocked on frame', () => {
    const full = { time: 'day', logs: 14, planks: 0, maxPlanks: 0, table: 1, door: 1, home: 'built', tablePlaced: true, castle: 'blocked' }
    assert.equal(F('craft', full, null, { castleWord: { word: 'blocked', kind: 'frame', left: 70 } }), false)
    assert.equal(F('craft', full, null, { castleWord: { word: 'blocked', kind: 'stone', left: 1 } }), true)
    assert.equal(F('craft', full, null, {}), true)
  })
  it('restWhy lists the blocked castle and the veto lines', () => {
    const why = restWhy(day, goalBot(), {}, ['rest'])
    assert.ok(why.includes('castle: next cell blocked, retrying later'), `why: ${why}`)
    assert.ok(why.includes('explore: castle blocked, waiting at the site'), `why: ${why}`)
    assert.ok(why.includes('forage: castle blocked, waiting at the site'), `why: ${why}`)
  })
})

describe('equip words in the model state (idkcraft-rwuu)', () => {
  const textOf = (items) => goalText(goalFacts(goalBot({ items }), {}))
  const fullKit = () => [
    { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'dirt', count: 32 },
  ]

  it('wooden pickaxe plus cobble reads pickaxe=wood', () => {
    const text = textOf([
      { name: 'wooden_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      { name: 'cobblestone', count: 3 }, { name: 'dirt', count: 32 },
    ])
    assert.ok(text.includes('pickaxe=wood'), `text: ${text}`)
  })

  it('no pickaxe reads pickaxe=no, no sword reads sword=no', () => {
    const text = textOf([{ name: 'dirt', count: 32 }])
    assert.ok(text.includes('pickaxe=no'), `text: ${text}`)
    assert.ok(text.includes('sword=no'), `text: ${text}`)
  })

  it('blocks=low rides on the tool words, below the dig-full mark', () => {
    const kit = (dirt) => [
      { name: 'stone_pickaxe', count: 1 }, { name: 'dirt', count: dirt },
    ]
    assert.ok(textOf(kit(5)).includes('blocks=low'), 'low blocks read low')
    assert.ok(textOf(kit(31)).includes('blocks=low'), 'near-full still reads low')
    assert.ok(!textOf(kit(32)).includes('blocks='), 'full blocks read quiet')
    // body-1: the text is identical across the 16 feasibility gate — no
    // mid-dig re-decide, the 16->32 dig completes.
    assert.equal(textOf(kit(15)), textOf(kit(16)))
    // core-2: a complete kit never sees the word at any count — no 31/32
    // churn on non-equip legs.
    for (const dirt of [0, 5, 15, 16, 31, 32, 40]) {
      const text = textOf([
        { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }, { name: 'dirt', count: dirt },
      ])
      assert.ok(!text.includes('blocks='), `dirt=${dirt}: ${text}`)
    }
  })

  it('a complete kit carries no equip words', () => {
    const text = textOf(fullKit())
    assert.ok(!text.includes('sword=no'), `text: ${text}`)
    assert.ok(!text.includes('pickaxe='), `text: ${text}`)
    assert.ok(!text.includes('blocks='), `text: ${text}`)
  })

  it('the equip criterion matches the new words exactly', () => {
    assert.ok(STEP_CRITERIA.equip.includes('sword is no'), STEP_CRITERIA.equip)
    assert.ok(STEP_CRITERIA.equip.includes('pickaxe is no or wood'), STEP_CRITERIA.equip)
    assert.ok(STEP_CRITERIA.equip.includes('blocks is low'), STEP_CRITERIA.equip)
  })
})
