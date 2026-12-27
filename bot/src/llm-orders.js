'use strict'

const { orderedFarmPending } = require('./farm-order')

// LLM orders (idkcraft-vf8e.6). With BOT_LLM_ORDERS=1 (and ANTHROPIC_API_KEY)
// a player's chat line the FSM cannot parse becomes a Messages-API call
// (brain.llmCall: the .5 token counters + LLM_TOKENS_PER_HOUR cap) that
// answers a JSON plan over a whitelist:
// - order steps = the existing chat orders, re-fed through handleChat as the
//   player's own line (every chat-time guard, refusal and executor stays);
// - work steps = goal MENU steps, pinned one at a time through
//   ctx.taskPlanStep, the stall-planner seam decide() already honours
//   (feasible + registered only); the pin is held while a night step
//   would win (nightHold), since pinMenu checks no safety for it.
// On v2, recognized bring orders additionally use a bounded goal stack and
// replan after action outcomes. Need/acquire retain prerequisites in the
// bot's inventory; the original bring goal remains until the toss or failure.
// The task executive runs each step as usual (orders keep their watchdog and
// park, work steps their decide/commit rules). No LLM on the tick: tick()
// only reads ctx to move to the next step. Flag off: nothing here runs.
// ponytail: raw Baritone #commands are not plan steps — on v2 bring/flat
// already drive #mine/#goto over the bridge with the protected-block guards;
// a raw #mine would bypass them. Loaded step skills (vf8e.17) join
// workSteps() once they sit in MENU; `do <step>` installs without a call.

const brain = require('./brain')
const goal = require('./goal')
const siteMod = require('./site')
const { NEED_LOGS } = require('./budget')
const { situationText } = require('./situation')
const metrics = require('./metrics')
const { STEP_EFFECT_TEXT } = require('./plan-consts')
const { isFinished, failReason, stepGen, chatStep } = require('./step')
const { WANT_MAX } = require('./behaviours/bringbase')
const { countItems } = require('./perception')
const worker = require('./worker')

const ORDER_TIMEOUT_MS = 20000
const STEP_MS = 10 * 60 * 1000 // one plan step's deadline
const PLAN_MAX = 6
const BRING_ROUNDS = 12
const BRING_DEPTH = 4
const MISS_TICKS = 3 // pin consumed without the step starting
const ASIDE_DIST = 18 // blocks walked off between failed tries
const ASIDE_MS = 30000
const RETRY_FAILS = 5 // failed/unstartable attempts in a row before a counted work order gives up
// m06g: a pinned work step that never starts chats WHY it can't instead
// of a generic 'not possible now' (prod: 'reforest 10' with no trees near
// failed 3x in 3-4 s while the real cause sat in the logs as
// failed:no-trees). Best-effort: any surprise keeps the generic line.
function missWhy(bot, ctx, o, s) {
  try {
    if (!s || ORDER_STEPS[s.step] || typeof goal.stepWhy !== 'function') return null
    const facts = goal.goalFacts(bot, ctx)
    const line = goal.stepWhy(s.step, facts, bot, ctx, o && o.text)
    if (typeof line !== 'string' || !line.includes(':')) return null
    const cut = line.replace(new RegExp('^' + s.step + ':\\s*'), '').slice(0, 120)
    if (!cut || cut === line || /not feasible$/.test(cut)) return null
    return 'failed:' + cut
  } catch (_) {
    return null
  }
}
// h0lo.71: stepWhy answers that mean the step's goal is already true.
const SATISFIED = /^(both beds are in|kit complete|stock full|no material owed|already inside|already at the site|yard lit|nothing to craft|home built)$/
function satisfied(result) {
  const why = failReason(result)
  return typeof why === 'string' && SATISFIED.test(why)
}

// LLM activity chooser (idkcraft-qxql.10): at a nothing-useful FSM pick the
// bot asks the model for 1-3 steps of useful work over the work whitelist.
// On whenever ANTHROPIC_API_KEY is set; LLM_CHOOSE=0 turns it off (the
// PLANNER default in brain.js:381). Rate-limited, never per tick; shares the
// llmCall token budget. Flat stays out (owner default); player-directed
// orders (bring/find/share) need a player.
const CHOOSE_MIN_MS_DEFAULT = 300000 // 5-min pause
const CHOOSE_WAIT_MAX_MS = 30 * 60 * 1000
const CHOOSE_MAX_STEPS = 3
const HOUSE_CHAIN = ['craft', 'equip', 'build', 'beds', 'light', 'gather', 'stockpile']

const ORDER_STEPS = {
  // codex: max = the executor's own clamp (bring WANT_MAX, flat FLAT_MAX_RADIUS) so a
  // bigger count refuses instead of silently delivering less and reporting done.
  bring: { args: 'item, count', max: WANT_MAX, what: `gets an item to the player (count at most ${WANT_MAX}): from the pack, the home chest, by crafting or smelting it, mining the block, shearing sheep, hunting for food, or beating leaves for saplings`, chat: (s) => `bring me ${s.item}${s.count ? ` ${s.count}` : ''}` },
  need: { args: 'item, count', max: WANT_MAX, what: `push an item prerequisite onto the goal stack (count at most ${WANT_MAX}, one stack: ask for the rest afterwards); solve it before resuming the parent` },
  acquire: { args: 'item, count', max: WANT_MAX, what: `obtain the current prerequisite and keep it in the bot inventory (count at most ${WANT_MAX})` },
  abandon: { args: '', what: 'abandon the current prerequisite and reconsider the parent goal' },
  find: { args: 'item', what: 'finds the nearest block of that name and leads the player to it', chat: (s) => `find me ${s.item}` },
  flat: { args: 'count', max: 64, what: 'levels the ground around the player, count = radius', chat: (s) => `flat ${s.count || 8}` },
  share: { args: '', what: 'hands the player everything carried except tools, weapons and armour', chat: () => 'share' },
}
// Work steps the plan may pin: not the night/safety steps (the FSM owns
// them), not deliver/rest/castle internals. Loaded step skills join below
// (skillSteps): they sit in goal.MENU and are registered like hand steps.
const WORK_STEPS = ['craft', 'equip', 'build', 'beds', 'light', 'gather', 'stockpile', 'bank', 'gear', 'forage', 'reforest', 'explore', 'castlefetch']
// Chooser synonyms: prod haiku answered mine/quarry for castle stone and
// chop/wood for logs; the whole plan used to die as outcome=invalid.
const CHOOSE_SYNONYMS = { mine: 'castlefetch', quarry: 'castlefetch', dig: 'castlefetch', fetch: 'castlefetch', castle_fetch: 'castlefetch', mine_stone: 'castlefetch', chop: 'gather', chop_wood: 'gather', gather_wood: 'gather', wood: 'gather', explore_far: 'explore', pack_room: 'stockpile', make_room: 'stockpile', deposit: 'stockpile', bank_items: 'bank' }

const SYSTEM = 'You turn a Minecraft player\'s chat line into a plan for their companion bot. ' +
  'Use only the listed step ids, in the order they must run. Item and block names are Minecraft registry ids (torch, water_bucket, iron_ore). ' +
  'Answer JSON only, no prose: {"plan":[{"step":"<id>","item":"<id>","count":<n>,"done":"<what is true when this step is done>"}]}. ' +
  'Leave out item/count when the step takes none. A work step (craft, equip, build, beds, light, gather, stockpile, bank, gear, forage, reforest, explore, or a skill step) with a player number runs that many times — count means repeats ("reforest 10" plans count 10). At most ' + PLAN_MAX + ' steps; use the fewest — an order step gathers, mines, crafts and smelts for itself, so never put forage or gather before it. ' +
  'A build step starts with no batch on hand when the pack holds almost no planks, so plan gather, craft and equip before build then. ' +
  'Answer {"plan":[]} when the line is not an order to the bot or no listed step can do it.'

const BRING_SYSTEM = 'You guide a Minecraft companion to fulfill the player’s requested item order. ' +
  'Choose only listed actions. When a prerequisite is missing, answer with a single need step; that pushes it onto the goal stack and you will be asked again. For a prerequisite goal use acquire to keep it; the parent resumes afterwards. If a prerequisite cannot be obtained, use abandon to reconsider its parent. For the root goal use bring with the requested item and remaining count. ' +
  'The "step" value is the bare action id ("need", "acquire", "abandon", "bring" or a listed work id), never id(args); the item goes in "item" as a registry id without namespace (e.g. "stick", not "minecraft:stick") and the number in "count". Example: {"plan":[{"step":"need","item":"stick","count":2,"done":"2 sticks held"}]}. ' +
  'Use observations and prior failures to try a different feasible approach; do not invent commands or claim success. ' +
  'Answer JSON only: {"plan":[{"step":"<id>","item":"<registry id>","count":<n>,"done":"<expected result>"}]}. ' +
  'Use only the listed actions and work skills, at most 6 steps. If no listed skill can help, return {"plan":[]}.'

function enabled(env = process.env) {
  return /^(1|true|yes)$/i.test(String(env.BOT_LLM_ORDERS || '')) && !!env.ANTHROPIC_API_KEY
}

// Chooser flag (qxql.10): on whenever the key is present, LLM_CHOOSE=0 off.
function chooseEnabled(env = process.env) {
  return !!env.ANTHROPIC_API_KEY && String(env.LLM_CHOOSE || '') !== '0'
}

function chooseMinMs(env = process.env) {
  const n = Number(env.LLM_CHOOSE_MIN_MS)
  return Number.isFinite(n) && n >= 0 ? n : CHOOSE_MIN_MS_DEFAULT
}

const CHOOSE_SYSTEM = 'You pick useful work for a Minecraft companion bot for the next ~10 minutes. ' +
  'Use only the listed step ids, in the order they must run. ' +
  'Answer JSON only, no prose: {"plan":[{"step":"<id>","count":<n>,"done":"<what is true when this step is done>"}],"why":"<one-line reason>","need":"<capability the bot lacks>"}. ' +
  'Leave out count when the step takes none. At most ' + CHOOSE_MAX_STEPS + ' steps; use the fewest. ' +
  'Prefer what the castle is missing when a castle order exists. ' +
  'When a material or food the work needs is missing, answer one step {"step":"need","item":"<registry id>","count":<n>} (n at most ' + WANT_MAX + ', one stack; a bigger total is clamped, ask for the rest after): the bot gets it (craft, gather, prerequisites first; any food item hunts animals and is met by any edible) and then resumes its work. For a castle wood need, use the family name planks, log, door, fence or fence_gate. ' +
  'Do not strip the area bare — gather only what a named need consumes. ' +
  'Answer {"plan":[],"need":"<capability the bot lacks>"} when no listed step helps.'

// Loaded step skills that sit in goal.MENU and are registered (vf8e.17):
// skills.js reports its last load; the ticker loads at startup when
// BOT_SKILLS is on, so this is a cache read in prod, never a load. Flag
// off (or not loaded yet): no skill joins, the lists stay byte-identical.
function skillSteps() {
  let skills = null
  try { skills = require('./skills') } catch (_) { return [] }
  try { if (!skills.enabled(process.env)) return [] } catch (_) { return [] }
  let names = null
  try { names = skills.stepSkills() } catch (_) { return [] }
  if (!Array.isArray(names)) return []
  return names.filter((n) => goal.MENU[n] && goal.registered(n))
}

function workSteps() {
  const base = WORK_STEPS.filter((n) => goal.MENU[n] && goal.registered(n))
  for (const n of skillSteps()) if (!base.includes(n)) base.push(n)
  return base
}

function stepList(bringGoal = false) {
  const lines = Object.entries(ORDER_STEPS).filter(([id]) => bringGoal ? ['bring', 'need', 'acquire', 'abandon'].includes(id) : !['need', 'acquire', 'abandon'].includes(id)).map(([id, s]) => `${id}(${s.args}): ${s.what}`)
  for (const id of workSteps()) {
    if (bringGoal && ['build', 'beds', 'light', 'reforest'].includes(id)) continue
    // A skill has no STEP_EFFECT_TEXT: fall back to its header description
    // (goal.STEP_CRITERIA), so the model still sees what it does.
    const effect = STEP_EFFECT_TEXT[id] || goal.STEP_CRITERIA[id] || id
    const when = goal.STEP_CRITERIA[id] ? ` (runs when: ${goal.STEP_CRITERIA[id].split(':')[0]})` : ''
    lines.push(`${id}: ${effect}${when}`)
  }
  return lines.join('\n')
}

// Chooser whitelist: work steps only (flat stays out per owner default;
// bring/find/share need a player). Same line shape as stepList.
function chooseStepList(bot, ctx, facts = bot ? goal.goalFacts(bot, ctx) : null) {
  const lines = ['need(item, count): get a missing material or food into the inventory, then resume work']
  for (const id of workSteps()) {
    const effect = STEP_EFFECT_TEXT[id] || goal.STEP_CRITERIA[id] || id
    const when = goal.STEP_CRITERIA[id] ? ` (runs when: ${goal.STEP_CRITERIA[id].split(':')[0]})` : ''
    const start = facts ? ` [can begin now with count=1: ${candidateFeasible(bot, ctx, { step: id, count: 1 }, facts) ? 'yes' : 'no'}]` : ''
    lines.push(`${id}: ${effect}${when}${start}`)
  }
  return lines.join('\n')
}

function cleanShort(v, max = 80) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

// situationText (situation.js) replaced stateText+inventoryText (qxql.9):
// the model sees castle progress, chests, holds and the owner ring.

// Prototype-safe whitelist read (vf8e.17 verifier): chat and model ids
// match [a-z0-9_]+, so `do constructor` / {"step":"__proto__"} hit inherited
// Object members on a plain ORDER_STEPS[id] lookup — and `.args` of that
// throws inside the chat handler, which has no try/catch. Only own entries
// count (the skills.js Object.hasOwn(OPS, op) precedent).
function orderStep(id) {
  return Object.hasOwn(ORDER_STEPS, id) ? ORDER_STEPS[id] : null
}

// Model answer -> { steps, why, need } | { error, why, need } | { empty, why, need }.
// The whitelist is the safety: an id outside it refuses the whole plan.
// opts: { maxSteps (default PLAN_MAX), allowOrders (default true — the
// chooser passes false so bring/find/flat/share never validate) }.
function validatePlan(ans, works = workSteps(), opts = {}) {
  const why = cleanShort(ans && ans.why, 80)
  const need = cleanShort(ans && ans.need, 80)
  const maxSteps = opts && typeof opts.maxSteps === 'number' ? opts.maxSteps : PLAN_MAX
  const allowOrders = !opts || opts.allowOrders !== false
  const raw = ans && Array.isArray(ans.plan) ? ans.plan : null
  if (!raw) return { error: 'no plan', why, need }
  if (raw.length === 0) return { empty: true, why, need }
  // Chooser (opts.need): keep the valid head of the plan, drop the rest.
  const lenient = !!opts.need
  if (raw.length > maxSteps && !lenient) return { error: `plan too long (${raw.length})`, why, need }
  const steps = []
  const res = validateSteps(lenient ? raw.slice(0, maxSteps) : raw, works, opts, allowOrders, steps, why, need)
  if (res && res.error && lenient && steps.length) return { steps, why, need, dropped: res.error }
  return res || { steps, why, need }
}

function validateSteps(raw, works, opts, allowOrders, steps, why, need) {
  for (const r of raw) {
    let id = r && typeof r.step === 'string' ? r.step.toLowerCase().trim() : ''
    const nsItem = (v) => String(v == null ? '' : v).toLowerCase().trim().replace(/^minecraft:/, '').replace(/\s+/g, '_')
    let sigItem = null
    let sigCount = null
    // vf8e.25.5: the real model copies the listed `need(item, count)` form
    // into step; accept it only for bring actions and only when it agrees
    // with any item/count fields given beside it.
    const sig = opts.bring || opts.need ? /^(need|acquire|bring)\(\s*([a-z0-9_:]+)\s*(?:,\s*(\d+)\s*)?\)$/.exec(id) : null
    if (sig) {
      id = sig[1]
      sigItem = nsItem(sig[2])
      sigCount = sig[3] != null ? Number(sig[3]) : null
      if ((r.item != null && nsItem(r.item) !== sigItem) || (r.count != null && sigCount != null && Number(r.count) !== sigCount)) return { error: `conflicting arguments in ${id}(...)`, why, need }
    }
    if (opts.need && Object.hasOwn(CHOOSE_SYNONYMS, id.replace(/[\s-]+/g, '_'))) id = CHOOSE_SYNONYMS[id.replace(/[\s-]+/g, '_')]
    const knownOrder = orderStep(id)
    const needOk = !!opts.need && id === 'need' // a5xy: the chooser may push one need onto a self goal stack
    if (['need', 'acquire', 'abandon'].includes(id) && !opts.bring && !needOk) return { error: `no step "${id}"`, why, need }
    if (knownOrder && !allowOrders && !needOk) return { error: `no step "${id.slice(0, 20)}"`, why, need }
    if (!knownOrder && !works.includes(id)) return { error: `no step "${id.slice(0, 20)}"`, why, need }
    const s = { step: id, done: typeof r.done === 'string' ? r.done.replace(/\s+/g, ' ').trim().slice(0, 80) : '' }
    if (knownOrder && knownOrder.args.includes('item')) {
      const item = sigItem || nsItem(r.item)
      if (!/^[a-z0-9_]{1,40}$/.test(item)) return { error: `${id} needs an item`, why, need }
      s.item = item
    }
    const rawCount = r.count != null ? r.count : sigCount
    if (knownOrder && knownOrder.args.includes('count') && rawCount != null) {
      let c = Math.floor(Number(rawCount))
      // h0lo.41: the model asks for the full missing total (469 stone); a prerequisite is clamped to one stack, the parent re-asks for the rest.
      if (Number.isFinite(c) && c > knownOrder.max && (id === 'need' || id === 'acquire')) c = knownOrder.max
      if (!(c >= 1 && c <= knownOrder.max)) return { error: `${id} count ${String(rawCount).slice(0, 8)}`, why, need }
      s.count = c
    }
    // A work step keeps a 1..64 count when the model gives one (vf8e.17):
    // hand steps ignore it at execution, skill steps read st.count.
    if (!knownOrder && r.count != null) {
      const c = Math.floor(Number(r.count))
      if (!(c >= 1 && c <= 64)) return { error: `${id} count ${String(rawCount).slice(0, 8)}`, why, need }
      s.count = c
    }
    steps.push(s)
  }
  return null
}

function label(s) {
  if (!s) return 'plan'
  return [s.step, s.item, s.count].filter((x) => x != null && x !== '').join(' ')
}

// vf8e.25.5 review: the retry hint names the rule the plan broke.
function invalidHint(error) {
  if (/mismatch|abandon/.test(String(error))) return 'bring: root item+remaining, only when no prerequisite is on the stack; acquire: current prerequisite only'
  return 'answer with listed bare step ids and separate item/count fields'
}

function validateBringPlan(result, goalState) {
  if (!result || !result.steps) return result
  const current = goalState.stack ? goalState.stack[goalState.stack.length - 1] : goalState
  for (const s of result.steps) {
    if (s.step === 'bring') {
      if (goalState.self || (goalState.stack && goalState.stack.length > 1) || s.item !== goalState.item || (s.count != null && s.count !== goalState.remaining)) return { error: 'bring target mismatch', tokens: result.tokens }
      s.count = goalState.remaining
    } else if (s.step === 'acquire') {
      if (!goalState.stack || goalState.stack.length < (goalState.self ? 1 : 2) || s.item !== current.item || (s.count != null && s.count !== current.count)) return { error: 'acquire target mismatch', tokens: result.tokens }
      s.count = current.count
    } else if (s.step === 'need') {
      s.count = s.count || 1
    } else if (s.step === 'abandon') {
      if (!goalState.stack || goalState.stack.length < 2) return { error: 'no prerequisite to abandon', tokens: result.tokens }
    } else if (orderStep(s.step) || ['build', 'beds', 'light', 'reforest'].includes(s.step)) {
      return { error: 'action outside bring goal', tokens: result.tokens }
    }
  }
  return result
}

// One Messages-API call -> { steps|error|empty, tokens }.
async function planOrder(bot, ctx, text, fetchFn, feedback) {
  const gs = feedback && (feedback.stack || [{ item: feedback.item, count: feedback.remaining }])
  const cur = gs && gs[gs.length - 1]
  // vf8e.25.6: name the current goal and what each action may target.
  const curText = cur ? `\nCurrent goal: ${cur.item} ${cur.count} (${gs.length > 1 || feedback.self ? 'prerequisite: acquire it, or need one missing input of it' : 'root: bring it, or need one missing input of it'}; never need ${cur.item} itself).` : ''
  const goalText = feedback ? `\n\nRequested item: ${feedback.item}; remaining count: ${feedback.remaining}. Goal stack (last is current): ${gs.map((g) => `${g.item} ${g.count}`).join(' > ')}.${curText}\nObserved prior actions: ${feedback.history.join('; ') || 'none'}. ${feedback.self ? 'This goal is for the bot itself (no player): acquire the root to keep it, never bring.' : 'A successful toss is not proof of player pickup.'}` : ''
  const user = `Order from the player: "${text}"${goalText}\n\nSituation:\n${situationText(bot, ctx)}\n\nSteps (id(args): what it does):\n${stepList(!!feedback)}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException('order timeout', 'TimeoutError')), ORDER_TIMEOUT_MS)
  let data
  try {
    const model = process.env.LLM_MODEL || brain.LLM_MODEL
    data = await brain.llmCall({
      use: 'orders',
      apiKey: process.env.ANTHROPIC_API_KEY,
      signal: ac.signal,
      fetchFn,
      body: {
        model,
        ...brain.llmModelConfig(model, 500),
        system: feedback ? BRING_SYSTEM : SYSTEM,
        messages: [{ role: 'user', content: user }],
      },
    })
  } finally {
    clearTimeout(timer)
  }
  const u = (data && data.usage) || {}
  const tokens = `${u.input_tokens | 0}/${u.output_tokens | 0}`
  const textBlock = (data && Array.isArray(data.content) ? data.content : []).find((b) => b && b.type === 'text')
  if (!textBlock && data && data.stop_reason === 'max_tokens') {
    return { error: 'max_tokens', outcome: 'max_tokens', tokens }
  }
  const out = (textBlock && textBlock.text) || ''
  let ans = null
  try { ans = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) } catch (_) { ans = null }
  return { ...validatePlan(ans, workSteps(), { bring: !!feedback }), tokens }
}

// One chooser call -> { steps|error|empty, why, need, tokens }.
async function planChoose(bot, ctx, regime, fetchFn) {
  const sit = situationText(bot, ctx)
  const facts = goal.goalFacts(bot, ctx)
  const live = `${goal.goalText(facts, ctx && ctx.home)} chestTodo=${facts.chestTodo}`
  const user = `Choose work: ${regime}\n\nSituation:\n${sit}\n\nLive work facts:\n${live}\n\nCapabilities (later steps may need prerequisites; begin with a startable step, or return an empty plan):\n${chooseStepList(bot, ctx, facts)}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException('order timeout', 'TimeoutError')), ORDER_TIMEOUT_MS)
  let data
  try {
    const model = process.env.LLM_MODEL || brain.LLM_MODEL
    data = await brain.llmCall({
      use: 'choose',
      apiKey: process.env.ANTHROPIC_API_KEY,
      signal: ac.signal,
      fetchFn,
      body: {
        model,
        ...brain.llmModelConfig(model, 500),
        system: CHOOSE_SYSTEM,
        messages: [{ role: 'user', content: user }],
      },
    })
  } finally {
    clearTimeout(timer)
  }
  const u = (data && data.usage) || {}
  const tokens = `${u.input_tokens | 0}/${u.output_tokens | 0}`
  const textBlock = (data && Array.isArray(data.content) ? data.content : []).find((b) => b && b.type === 'text')
  if (!textBlock && data && data.stop_reason === 'max_tokens') {
    return { error: 'max_tokens', outcome: 'max_tokens', why: '', need: '', tokens, situation: sit }
  }
  const out = (textBlock && textBlock.text) || ''
  let ans = null
  try { ans = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) } catch (_) { ans = null }
  return { ...validatePlan(ans, workSteps(), { maxSteps: CHOOSE_MAX_STEPS, allowOrders: false, need: true }), tokens, situation: sit }
}

// Castle order active for the chooser regime: a castle site exists and the
// menu word is not none/done. Best-effort, never throws.
function castleActive(ctx, facts) {
  try {
    if (!ctx || !ctx.castle || !ctx.castle.site) return false
    const w = facts && facts.castle
    if (w === 'none' || w === 'done') return false
    return true
  } catch (_) { return false }
}

// Roster player online (not a peer bot): the chooser chats plan: only then,
// else log only. Mirrors task.ownerOnline without requiring task (cycle).
function rosterOnline(bot) {
  try {
    const e = process.env
    const bots = worker.botNames()
    return Object.keys(worker.players(bot) || {}).some((n) => !bots.includes(n))
  } catch (_) { return false }
}

// Trigger predicate (qxql.10): the FSM's pick is nothing-useful, the bot is
// in work mode with no plan running or asking, and the rate limit allows it.
// Pure except for the flag/env read; never throws.
function shouldChoose(pick, ctx, facts, now = Date.now()) {
  try {
    if (!chooseEnabled()) return false
    if (!ctx || !ctx.work || ctx.paused) return false
    if (ctx.llmOrder || ctx.llmAsk || orderedFarmPending(ctx)) return false
    if (typeof pick !== 'string' || !pick) return false
    const t = now == null ? Date.now() : now
    const min = chooseMinMs()
    const wait = (ctx && typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0) ? ctx.llmChooseWait : min
    const at = (ctx && typeof ctx.llmChooseAt === 'number') ? ctx.llmChooseAt : 0
    if (!(t - at >= wait)) return false
    const time = (facts && facts.time) || 'day'
    if (pick === 'idle' || pick === 'explore') return true
    if ((pick === 'stay' || pick === 'rest') && time === 'day') return true
    if (HOUSE_CHAIN.includes(pick) && castleActive(ctx, facts)) return true
    return false
  } catch (_) { return false }
}

// 8hpy.2 JEV-first chooser: a deterministic candidate list (feasible work
// steps + needs read from facts), ranked by JEV; the LLM only when JEV has no
// confident pick or the list is empty, and at most once per stall episode.
const CHOOSE_EP_LLM_MAX = 2 // LLM calls per stall episode: choose + 1 replan
const CHOOSE_JEV_MIN_CONF = 0.5 // = task.TASK_PLAN_MIN_CONF (task requires this module)
const CASTLE_WOOD_NEEDS = new Map([
  ['planks', 'planks'], ['frame', 'log'], ['door', 'door'], ['fence', 'fence'], ['gate', 'fence_gate'],
])

// Use castlefetch's finished items for each family. Restrict its door list
// to plank-based variants so a copper recipe cannot win the wood search.
function woodNeedNames(bot, item) {
  const wood = [...CASTLE_WOOD_NEEDS].find(([, alias]) => alias === item)
  if (!wood) return null
  const [kind] = wood
  const cf = require('./behaviours/castlefetch')
  const names = kind === 'frame' ? cf.chestNames(bot, kind)[0] : cf.craftNames(bot, kind)
  const variants = kind === 'door' ? names.filter((n) => bot.registry?.itemsByName?.[n.replace(/_door$/, '_planks')]) : names
  return variants?.length ? variants : null
}

// Wood needs keep the same identity as the available wood changes. Other
// kinds use the existing craft or chest selection.
function kindNeedItem(bot, kind) {
  const wood = CASTLE_WOOD_NEEDS.get(kind)
  if (wood) return wood
  let names = []
  try {
    const cf = require('./behaviours/castlefetch')
    names = cf.craftNames(bot, kind)
    if (!names.length) names = (cf.chestNames(bot, kind)[0]) || []
  } catch (_) { names = [] }
  if (!names.length) return kind
  let fam = []
  try { fam = bot.inventory.items().map((i) => i.name).filter((n) => /_(log|planks)$/.test(n)).map((n) => n.replace(/(log|planks)$/, '')) } catch (_) { fam = [] }
  return names.find((n) => fam.some((f) => n.startsWith(f))) || names[0]
}
function chooseCandidates(bot, ctx, facts) {
  const out = []
  const needs = new Map()
  const addNeed = (item, n) => {
    const count = Math.max(1, Math.min(n | 0, 16, WANT_MAX))
    if (!item || needs.has(item) || heldFor(bot, item, true) >= count) return
    needs.set(item, count)
    out.push({ id: `need_${item}`, step: 'need', item, count, what: `get ${count} ${item} into the inventory, then resume work` })
  }
  try {
    const castle = require('./behaviours/castle')
    const cw = ctx && ctx.castleWord
    if (castleActive(ctx, facts) && cw && typeof cw.kind === 'string' && cw.kind && castle.usable(bot, cw.kind, ctx) <= 0) addNeed(kindNeedItem(bot, cw.kind), cw.left)
    if (castleActive(ctx, facts) && castle.siteLoaded(bot, ctx.castle) === true) {
      for (const [k, v] of Object.entries(castle.progressByKind(bot, ctx.castle) || {})) {
        const left = (v.total | 0) - (v.done | 0)
        if (left > 0 && k !== 'moat' && castle.usable(bot, k, ctx) <= 0) addNeed(kindNeedItem(bot, k), left)
      }
    }
  } catch (_) { /* castle needs best-effort */ }
  if (facts && typeof facts.health === 'number' && facts.health < 10) addNeed('food', 3) // generic food route: any edible meets it
  for (const id of workSteps()) {
    if (candidateFeasible(bot, ctx, { step: id, count: 1 }, facts)) out.push({ id, step: id, count: 1, what: STEP_EFFECT_TEXT[id] || goal.STEP_CRITERIA[id] || id })
  }
  return out
}

// Stall episode: lasts until the castle/house progress or the regime changes.
function chooseEpisode(bot, ctx, facts, regime) {
  const p = ctx && ctx.castle && ctx.castle.progress
  return `${regime}|${p ? p.done : '-'}|${facts ? facts.home : '-'}`
}
// Held count of the items the episode's need candidates named (food: any
// edible). Only these end the episode; unrelated gathering does not.
function needHeld(bot, items) {
  let n = 0
  for (const i of items) n += heldFor(bot, i, true)
  return n
}

async function jevChoose(bot, ctx, regime, cands, fetchFn) {
  const key = process.env.TYPESAFE_API_KEY
  if (!key || !cands.length) return null
  const criteria = {}
  for (const c of cands) criteria[c.id] = c.what
  const ans = await brain.planner(key, fetchFn).plan({
    state: { task: `choose work: ${regime}`, situation: situationText(bot, ctx) },
    instructions: 'Pick the most useful next work for this Minecraft companion bot. Prefer what the castle is missing; get a missing material or food first.',
    criteria,
  })
  if (!ans || (typeof ans.confidence === 'number' && ans.confidence < CHOOSE_JEV_MIN_CONF)) return null
  return cands.find((c) => c.id === ans.step) || null
}

// Chat entry: ask for a plan, never blocking the chat handler. One ask in
// flight (ctx.llmAsk); a running plan (ctx.llmOrder) is replaced only by a
// valid new plan — chatter answered {"plan":[]} leaves it alone.
// req = { text, by, ticker, feed(line), fallback } — fallback is the FSM's
// own refusal, chatted when no plan comes back.
// Chooser: req.choose = { regime, trigger }; text = `choose work: ${regime}`,
// by is forced to 'self', the plan: line chats only with a roster player
// online (else log only), and every call logs an `llm choose` line.
function ask(bot, ctx, req, fetchFn) {
  if (!ctx || ctx.llmAsk) return false
  const isChoose = !!(req && req.choose)
  if (isChoose && (orderedFarmPending(ctx) || chooserYieldsToQuarry(bot, ctx))) return false
  const a = { text: String(req.text).slice(0, 200), at: Date.now() }
  ctx.llmAsk = a
  if (isChoose) {
    const min = chooseMinMs()
    if (typeof ctx.llmChooseWait !== 'number' || ctx.llmChooseWait < 0) ctx.llmChooseWait = min
    ctx.llmChooseAt = a.at
  }
  const say = (line) => { try { bot.chat(line) } catch (_) { /* chat best-effort */ } }
  return (async () => {
    if (isChoose) {
      const regime = (req.choose && req.choose.regime) || 'no-order'
      const trigger = (req.choose && req.choose.trigger) || '?'
      let facts0 = null
      let cands = []
      try { facts0 = goal.goalFacts(bot, ctx); cands = chooseCandidates(bot, ctx, facts0) } catch (_) { cands = [] }
      // Stall episode (8hpy.2): same regime/progress and the same held count of
      // the items its need candidates named. JEV picks are tried once per
      // episode; the LLM tier answers at most once per episode.
      const epKey = chooseEpisode(bot, ctx, facts0, regime)
      let ep = ctx.llmChooseEp
      // Only a gain is progress (eating/placing lowers the count); the episode
      // also expires after CHOOSE_WAIT_MAX_MS so a no-order bot is never silent.
      if (!ep || ep.key !== epKey || needHeld(bot, ep.items) > ep.held || Date.now() - ep.at > CHOOSE_WAIT_MAX_MS) {
        const items = cands.filter((c) => c.step === 'need').map((c) => c.item)
        ep = ctx.llmChooseEp = { key: epKey, items, held: needHeld(bot, items), tried: [], llm: 0, replans: 0, at: Date.now() }
      } else ep.held = Math.min(ep.held, needHeld(bot, ep.items))
      const open = cands.filter((c) => !ep.tried.includes(c.id))
      let jp = null
      // No JEV key: no await, the LLM ask starts in the same turn as before.
      if (process.env.TYPESAFE_API_KEY) try { jp = await jevChoose(bot, ctx, regime, open, fetchFn) } catch (err) { console.log(`choose jev error="${String(err && err.message ? err.message : err).slice(0, 60).replace(/"/g, "'")}"`) }
      if (ctx.llmAsk !== a) return
      if (orderedFarmPending(ctx)) { ctx.llmAsk = null; return }
      const sayC = rosterOnline(bot) ? say : () => {}
      // Re-check against a fresh list (work steps: candidateFeasible inside):
      // a pick gone stale during the await counts as no pick.
      if (jp) {
        let fresh = []
        try { fresh = chooseCandidates(bot, ctx, goal.goalFacts(bot, ctx)) } catch (_) { fresh = [] }
        if (!fresh.some((c) => c.id === jp.id && !ep.tried.includes(c.id))) { console.log(`choose jev stale pick=${jp.id}`); jp = null }
      }
      if (jp) {
        ctx.llmAsk = null
        ep.tried.push(jp.id) // a JEV pick runs once per episode; done resets the episode
        console.log(`choose tier=jev pick=${jp.id} candidates=${open.length}`)
        const base = { text: a.text, by: 'self', ticker: req.ticker || null, feed: null, explicit: false, choose: true }
        if (jp.step === 'need') {
          const g = { item: jp.item, remaining: jp.count, self: true }
          installPlan(bot, ctx, { ...base, bringGoal: g }, [{ step: 'acquire', item: g.item, count: g.remaining }], sayC)
        } else installPlan(bot, ctx, base, [{ step: jp.step, count: 1 }], sayC)
        if (ctx.llmOrder) ctx.llmOrder.jev = true // no LLM replan for a JEV pick
        return
      }
      if (ep.llm >= 1) {
        ctx.llmAsk = null
        const cur = typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0 ? ctx.llmChooseWait : chooseMinMs()
        ctx.llmChooseWait = Math.min(cur * 2, CHOOSE_WAIT_MAX_MS)
        console.log(`choose tier=none pick=- candidates=${open.length}`)
        return
      }
      let r
      try {
        r = await planChoose(bot, ctx, regime, fetchFn)
      } catch (err) {
        const msg = String(err && err.message ? err.message : err)
        r = { error: err && err.name === 'TimeoutError' ? 'timeout' : msg.startsWith('llm budget') ? 'budget' : msg.slice(0, 40), outcome: msg.startsWith('llm budget') ? 'budget' : 'error', why: '', need: '' }
      }
      if (ctx.llmAsk !== a) return // cancelled mid-ask (stop / follow me / go work)
      ctx.llmAsk = null
      if (orderedFarmPending(ctx)) return
      if (r.outcome !== 'error' && r.outcome !== 'budget') ep.llm++ // a transient failure keeps the episode's call
      // a5xy: a need step drives the bring goal stack for the bot itself;
      // the rest of the plan is dropped (the FSM resumes work afterwards).
      const nd = r.steps && r.steps.find((s) => s.step === 'need')
      // h0lo.43 (prod bot3 463 s chasing cobblestone with castleWord=clear): a
      // castle-stalled need the castle does not owe is refused; the stall is
      // reach, so the castle's timed holds expire and it re-scans for a new stand.
      let unowed = false
      if (nd && regime === 'castle-stalled' && !isSelfFood(nd.item)) {
        // Fresh read: the pack and the castle word moved during the await.
        try { const f = goal.goalFacts(bot, ctx); unowed = f.castle === 'clear' && !chooseCandidates(bot, ctx, f).some((c) => c.step === 'need' && c.item === nd.item) } catch (_) { unowed = false }
      }
      if (unowed) {
        const bl = ctx.castle && ctx.castle.blocked
        if (bl) for (const e of Object.values(bl)) if (e && !e.retired && e.why === 'unreachable' && e.until > Date.now()) e.until = Date.now()
        ctx.castleScanAt = 0
        const cur = typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0 ? ctx.llmChooseWait : chooseMinMs()
        ctx.llmChooseWait = Math.min(cur * 2, CHOOSE_WAIT_MAX_MS)
        delete r.steps
        r.outcome = 'invalid'
        r.error = `need not owed ${nd.item}`
      } else if (nd && heldFor(bot, nd.item, true) >= (nd.count || 1)) {
        // core-1: an already-held need would end done at once and unpark a
        // stall it never fixed; the FSM pick stands, the backoff keeps doubling.
        const cur = typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0 ? ctx.llmChooseWait : chooseMinMs()
        ctx.llmChooseWait = Math.min(cur * 2, CHOOSE_WAIT_MAX_MS)
        delete r.steps
        r.outcome = 'held'
        r.error = `need already held ${nd.item}`
      } else if (nd) r.steps = [{ ...nd, count: nd.count || 1 }]
      else if (r.steps) {
        // Expand build before admission: an empty kit starts with gather,
        // even when the raw build capability cannot run yet. The tail is
        // allowed to depend on the first step's work.
        r.steps = expandBuildPlan(bot, r.steps, workSteps())
        const facts = goal.goalFacts(bot, ctx)
        const deferred = facts.time !== 'day' && nightHold(bot, ctx)
        // h0lo.71: the sequencer skips an infeasible step, so any startable step admits the plan.
        if (!deferred && !r.steps.some((s) => candidateFeasible(bot, ctx, s, facts))) {
          r.error = `cannot start ${label(r.steps[0])}`
          delete r.steps
          // Preserve the failed-plan throttle without installing a futile
          // plan just to reach end()'s backoff a few ticks later.
          const cur = typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0 ? ctx.llmChooseWait : chooseMinMs()
          ctx.llmChooseWait = Math.min(cur * 2, CHOOSE_WAIT_MAX_MS)
        }
      }
      const ms = Date.now() - a.at
      const outcome = r.steps ? 'ok' : r.empty ? 'empty' : (r.outcome || 'invalid')
      try { metrics.llmCalls.inc({ use: 'choose', outcome }) } catch (_) { /* metric best-effort */ }
      const plan = r.steps ? r.steps.map(label).join('>') : '-'
      const need = (r.need || '').replace(/"/g, "'")
      const why = (r.why || '').replace(/"/g, "'")
      const sit = (r.situation || '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ').slice(0, 160)
      // bv9x: the error reason used to die here (plan=- need="" why=""), so a
      // prod sweep could not tell a bad key from a dead route. Always log it.
      console.log(`llm choose regime=${regime} trigger=${trigger} outcome=${outcome}${outcome === 'invalid' ? ` invalid why="${(r.error || '').replace(/"/g, "'")}"` : r.dropped ? ` dropped="${r.dropped.replace(/"/g, "'")}"` : ''} plan=${plan} need="${need}" why="${why}" situation="${sit}" tokens=${r.tokens || '0/0'} ms=${ms} err="${(r.error || '').replace(/"/g, "'")}"`)
      console.log(`choose tier=llm pick=${plan} candidates=${open.length}`)
      if (!r.steps) return // fallback: the FSM pick stands, log only
      const sayChoose = rosterOnline(bot) ? say : () => {}
      if (nd) {
        const g = { item: nd.item, remaining: r.steps[0].count, self: true }
        installPlan(bot, ctx, { text: a.text, by: 'self', ticker: req.ticker || null, feed: null, explicit: false, choose: true, bringGoal: g }, [{ step: 'acquire', item: g.item, count: g.remaining, done: nd.done }], sayChoose)
        return
      }
      installPlan(bot, ctx, { text: a.text, by: 'self', ticker: req.ticker || null, feed: null, explicit: false, choose: true }, r.steps, sayChoose)
      return
    }
    let r
    try {
      r = await planOrder(bot, ctx, a.text, fetchFn, req.bringGoal)
      if (req.bringGoal) r = validateBringPlan(r, req.bringGoal)
      // vf8e.25.5: one retry with the validation error as feedback (shared
      // token budget via llmCall; dropped when the ask was cancelled).
      if (req.bringGoal && !r.steps && !r.empty && !r.outcome && r.error && ctx.llmAsk === a) {
        console.log(`llm order by=${req.by} text="${a.text}" outcome=invalid plan=${r.error} tokens=${r.tokens || '0/0'} retry=1`)
        try { metrics.llmCalls.inc({ use: 'orders', outcome: 'invalid' }) } catch (_) { /* metric best-effort */ }
        const fb = { ...req.bringGoal, history: [...(req.bringGoal.history || []), `invalid plan: ${r.error}; ${invalidHint(r.error)}`] }
        r = validateBringPlan(await planOrder(bot, ctx, a.text, fetchFn, fb), req.bringGoal)
      }
    } catch (err) {
      const msg = String(err && err.message ? err.message : err)
      r = { error: err && err.name === 'TimeoutError' ? 'timeout' : msg.startsWith('llm budget') ? 'budget' : msg.slice(0, 40), outcome: msg.startsWith('llm budget') ? 'budget' : 'error' }
    }
    if (ctx.llmAsk !== a) return // cancelled mid-ask (stop / follow me / go work)
    ctx.llmAsk = null
    const ms = Date.now() - a.at
    const outcome = r.steps ? 'ok' : r.empty ? 'empty' : (r.outcome || 'invalid')
    try { metrics.llmCalls.inc({ use: 'orders', outcome }) } catch (_) { /* metric best-effort */ }
    console.log(`llm order by=${req.by} text="${a.text}" outcome=${outcome} plan=${r.steps ? r.steps.map(label).join('>') : (r.error || '-')} tokens=${r.tokens || '0/0'} ms=${ms}`)
    if (r.empty) { if (req.fallbackFn) req.fallbackFn(); else if (req.fallback) say(req.fallback); return }
    if (!r.steps) {
      // Chatter that failed to plan stays silent (log only); an explicit
      // `plan <order>` or a refused order gets its answer.
      if (req.fallbackFn) req.fallbackFn()
      else if (req.fallback || req.explicit) say(req.fallback || `I can't plan that (${r.error}) — try: help`)
      return
    }
    installPlan(bot, ctx, { text: a.text, by: req.by, ticker: req.ticker, feed: req.feed, explicit: req.explicit, bringGoal: req.bringGoal }, r.steps, say)
  })()
}

// qf05: the model answers an empty-kit `build here` with single-step
// `build`; the pin never starts (MENU.build needs a plank batch on hand)
// and the plan fails `not possible now` (prod 2026-10-24: 3x after a
// confident flat, the bot died twice). Expand a trailing build with no
// kit step before it to the gather>craft>equip>build shape the good
// plans already use. Pack read only (best-effort, never throws): a chest
// batch still starts build when the pack holds one, so a full pack is
// untouched; unregistered kit steps never enter (works filter).
const KIT_STEPS = ['gather', 'craft', 'equip']
const BUILD_BATCH = 16 // MENU.build (re)starts on a batch of up to 16 planks
// Pack counts with the goalFacts rules (goal.js: *_log, *_planks,
// *_pickaxe, *_sword). Null when unreadable: no rewrite then.
function packCounts(bot) {
  try {
    const n = { planks: 0, logs: 0, pickaxe: 0, sword: 0 }
    for (const i of bot.inventory.items()) {
      if (!i || typeof i.name !== 'string') continue
      const c = i.count | 0
      if (i.name.endsWith('_planks')) n.planks += c
      else if (i.name.endsWith('_log')) n.logs += c
      else if (i.name.endsWith('_pickaxe')) n.pickaxe += c
      else if (i.name.endsWith('_sword')) n.sword += c
    }
    return n
  } catch (_) {
    return null
  }
}
function packPlanks(bot) {
  try {
    const n = packCounts(bot)
    return n ? n.planks : null
  } catch (_) {
    return null
  }
}
function expandBuildPlan(bot, steps, works) {
  try {
    if (!Array.isArray(steps) || !steps.length) return steps
    const last = steps[steps.length - 1]
    if (!last || last.step !== 'build') return steps
    if (steps.slice(0, -1).some((s) => s && KIT_STEPS.includes(s.step))) return steps
    const pack = packCounts(bot)
    if (!pack || !(pack.planks < BUILD_BATCH)) return steps
    const have = Array.isArray(works) ? works : workSteps()
    // Only the kit steps the pack actually lacks (r1): a geared bot with
    // logs on hand needs craft alone — an unconditional `equip` re-created
    // the same not-possible-now (build feasible, the equip pin never
    // starts, 3 rejected pins). Craft always joins: the expansion only
    // fires below a batch, so logs still want converting.
    const want = []
    if (pack.logs < NEED_LOGS) want.push('gather')
    want.push('craft')
    if (!(pack.pickaxe > 0 && pack.sword > 0)) want.push('equip')
    const chain = want.filter((n) => have.includes(n)).map((step) => ({ step, done: '' }))
    if (!chain.length) return steps
    console.log(`llm order build expand pack=log${pack.logs}/plank${pack.planks} plan=${steps.map(label).join('>')}`)
    return [...steps.slice(0, -1), ...chain, { ...last }]
  } catch (_) {
    return steps
  }
}

// qf05: an addressed `build here` (`bot2 build here`, no colon) reaches
// the model as chatter, so the plan's `build` step works the OLD home
// while the flat anchor — and the speaker — stand elsewhere; the
// goal-fsm then gohomes to that old built home (prod: 20-80 blocks
// off-site) and the anchor is lost. Site the order like the direct
// `build here` handler (chat.js: anchor first, speaker fallback, same
// range gate) before the plan installs: a fresh unbuilt site also makes
// gohome infeasible, so the bot stays at the anchor till build starts.
// Best-effort, never throws; null = kept the old home.
const BUILD_HERE_RE = /build here/i
const BUILD_HERE_RANGE = 64 // chat.js BUILD_HERE_RANGE: past it the speaker is last-known, not live
function siteBuildHere(bot, ctx, req, steps) {
  try {
    if (!req || typeof req.text !== 'string' || !BUILD_HERE_RE.test(req.text)) return null
    // r1: the text match alone false-positives (`don't build here; bring
    // me a torch` with a bring-only plan re-sited the real home) — only a
    // plan that actually builds may move the site.
    if (!Array.isArray(steps) || !steps.some((s) => s && s.step === 'build')) return null
    const ticker = req.ticker
    if (!ticker || typeof ticker.setHome !== 'function') return null
    let speaker = null
    try {
      const e = (worker.players(bot) || {})[req.by]
      if (e && e.entity && e.entity.position && typeof e.entity.position.x === 'number') speaker = e.entity.position
    } catch (_) { speaker = null }
    let bp = null
    try {
      const p = bot && bot.entity && bot.entity.position
      if (p && typeof p.x === 'number') bp = p
    } catch (_) { bp = null }
    const around = speaker || bp
    if (!around) return null
    // Same far-speaker veto as the direct handler (chat.js): stale
    // coordinates must not yank the site across the map.
    if (speaker && bp && typeof speaker.y === 'number' && typeof bp.y === 'number' &&
      Math.hypot(bp.x - speaker.x, bp.y - speaker.y, bp.z - speaker.z) > BUILD_HERE_RANGE) return null
    const anchor = siteMod.flatAnchorEnd(ctx && ctx.flatEnd, !!(ctx && ctx.flat), around, Date.now())
    const site = (anchor && goal.siteFor(bot, anchor)) || goal.siteFor(bot, around)
    if (!site) return null
    ticker.setHome(site, { fresh: true })
    const st = (site && site.site) || {}
    console.log(`llm order build-here site=${st.x},${st.y},${st.z} anchor=${anchor ? 'flat' : 'speaker'}`)
    return site
  } catch (_) {
    return null
  }
}

function chooserYieldsToQuarry(bot, ctx) {
  return ctx.castle?.fleetProject && require('./castle-quarry').savedReturn(bot, ctx, true)
}

// Install validated plan steps as the running order (vf8e.17): ask()'s
// tail and the deterministic `do` verb share it. Replaces any running
// plan and chats the plan line. No model call, no token or metric touch.
// Steps must already be whitelisted (validatePlan/doPlan): the executive
// below (startStep/tick/release) reads ORDER_STEPS by id without re-check.
// qf05: a build-here order sites the home first, and an empty-kit build
// plan expands gather-first — both best-effort, the installed line chats
// what actually runs.
function installPlan(bot, ctx, req, steps, say) {
  if (!ctx || !Array.isArray(steps) || !steps.length) return false
  if (req.choose && chooserYieldsToQuarry(bot, ctx)) return false
  if (ctx.llmOrder) { release(ctx, ctx.llmOrder); console.log(`llm order end text="${ctx.llmOrder.text}" result=replaced`) }
  siteBuildHere(bot, ctx, req, steps)
  if (!req.choose) steps = expandBuildPlan(bot, steps, workSteps())
  // zz85: player-issued = outranks the castle veto (vetoes.castleFirst).
  // Bare orders (`reforest 10`) arrive with explicit unset — only the
  // chooser (by 'self') and peer chatter (never installed) are not
  // player-issued, and llmAsk never fires for peer bots (chat.js).
  const playerIssued = typeof req.by === 'string' && req.by !== '' && req.by !== 'self'
  ctx.llmOrder = { text: String(req.text).slice(0, 200), by: req.by, ticker: req.ticker, feed: req.feed, steps, i: 0, cur: null, at: Date.now(), feeding: false, explicit: !!req.explicit || playerIssued, choose: !!req.choose, n0: steps.length, doneN: 0, failN: 0 }
  if (req.bringGoal) {
    ctx.llmOrder.bringGoal = { ...req.bringGoal, history: [], rounds: 1, stack: [{ item: req.bringGoal.item, count: req.bringGoal.remaining }], total: req.bringGoal.remaining }
    ctx.llmOrder.bringRoot = ctx.llmOrder.bringGoal // outlives the bringGoal drop, for the final count line
  }
  const line = `plan: ${steps.map(label).join(', then ')}`.slice(0, 250)
  if (req.choose) console.log(`llm order chooser ${line}`) // h0lo.71: chooser plans never chat
  else if (typeof say === 'function') say(line)
  else { try { bot.chat(line) } catch (_) { /* chat best-effort */ } }
  return true
}

// Pin-args mirror (vf8e.17): ctx.taskPlanArgs tracks the ctx.taskPlanStep
// pin — written and withdrawn at the same executive sites — except it
// survives pinMenu's consume, so goalFacts keeps `pinned` (and the skill
// wrapper its st.count/st.by) while the executive owns the step. It carries
// the step id too: the pin alone cannot say who owns a consumed pin, and
// goal.js must not require this module back (dependency cycle).
function pinArgs(ctx, o, s) {
  if (!ctx) return
  ctx.taskPlanArgs = { step: s.step, count: s.count, by: o.by }
}
function dropArgs(ctx) {
  if (!ctx) return
  ctx.taskPlanArgs = null
}

// Owner stop / follow me / go work: the plan and any ask in flight end.
function cancel(ctx, why = 'stop') {
  if (!ctx) return
  const o = ctx.llmOrder
  if (o) {
    console.log(`llm order end text="${o.text}" result=${why} step=${o.i + 1}/${o.steps.length}`)
    // A pin the arbiter has not consumed yet would still force the step.
    const s = o.steps[o.i]
    if (s && ctx.taskPlanStep === s.step) ctx.taskPlanStep = null
  }
  ctx.llmOrder = null
  ctx.llmAsk = null
  ctx.llmChooseEp = null // stop / go work / follow me: a new stall episode
  dropArgs(ctx) // a pin the arbiter never consumed must not leak args into a later run
}

// True while the sequencer re-feeds its own chat line: the chat hooks must
// not send that line back to the model.
function feeding(ctx) {
  return !!(ctx && ctx.llmOrder && ctx.llmOrder.feeding)
}

function orderBusy(ctx) {
  return !!(ctx.bring || ctx.pendingSearch || ctx.lead || (ctx.flat && !ctx.flat.parked))
}

// A work pin has no safety check in goal.pinMenu (the stall planner's
// one-shot), so the plan holds its pins while a night/safety step owns or
// would take the body — it re-pins when that ends.
const NIGHT = ['stay', 'gohome', 'shelter']
function nightHold(bot, ctx) {
  // ctx.step is the goal arbiter's only in work mode (stale otherwise).
  if (ctx.work && NIGHT.includes(ctx.step) && !isFinished(ctx.stepStatus)) return true
  try {
    const f = goal.goalFacts(bot, ctx)
    // A daytime `come home` hold also sets inShelter: that is an owner
    // order the plan replaces (ticker.work releases it), not night safety.
    if (ctx.inShelter && f.time !== 'day') return true
    return NIGHT.includes(goal.goalFsm(f, NIGHT.filter((n) => goal.MENU[n] && goal.MENU[n].feasible(f, bot, ctx))))
  } catch (_) { return false }
}

function stillFeasible(bot, ctx, step) {
  try { return !!(goal.MENU[step] && goal.MENU[step].feasible(goal.goalFacts(bot, ctx), bot, ctx) && goal.registered(step)) } catch (_) { return false }
}

// A self-selected exploration leg can give way only to the same funded work
// the ordinary daytime menu would actually choose, including its route holds.
function fundedFleetMenu(bot, ctx, facts) {
  const st = ctx?.castle
  if (facts?.time !== 'day' || !st?.fleetProject || st.parked || st.phase === 'complete' ||
      !require('./behaviours/packroom').ordinaryStorageWork(ctx) || ctx.capacityBank ||
      (ctx.home?.ownerRequestedBuild && !ctx.home.built) || (ctx.step === 'castlefetch' && ctx.stepStatus === 'running' && ctx.castleFetch)) return null
  const local = facts.castle === 'clear' && ctx.castleWord?.prepWait
  const kind = local ? ctx.castleWord.kind : /^(.*)-(?:batch|some)$/.exec(facts.castle)?.[1]
  if (!kind) return null
  const left = !local && ctx.castleWord?.kind === kind ? ctx.castleWord.left : 0
  if (require('./behaviours/castle').usable(bot, kind, ctx, left) <= 0 ||
      !require('./fleet-castle').isCurrent(bot, st)) return null
  const ordinary = { ...facts, pinned: 'none', pinCount: 0 }
  const names = goal.menuNames(ordinary, bot, ctx, goal.goalText(ordinary, ctx.home))
  const work = goal.displacedFromCastle(bot, ctx) ? 'gocastle' : 'castle'
  return names.includes('castle') && goal.goalFsm(ordinary, names) === work ? names : null
}

function yieldChooserExplore(bot, ctx, facts) {
  const o = ctx.llmOrder
  if (!o?.choose || o.explicit || o.by !== 'self' || o.bringGoal || o.steps[o.i]?.step !== 'explore') return null
  const menu = fundedFleetMenu(bot, ctx, facts)
  if (menu) end(bot, ctx, o, 'castle-ready')
  return menu
}

// The pin menu's predicate, with the hypothetical candidate's pin/count.
// Never install a live pin to probe an alternative: bank and promoted
// skills can require these facts even before they own the body.
function candidateFeasible(bot, ctx, s, facts) {
  try {
    const current = facts || goal.goalFacts(bot, ctx)
    if (s.step === 'explore' && !ctx?.llmOrder) {
      // A no-target timeout can outlast the work log and send the crew
      // scouting again immediately after each return to the prep site.
      const st = ctx?.castle
      if (st?.fleetProject && !st.parked && st.phase !== 'complete' &&
          (st.phase === 'prep' || Date.now() - ctx.castlePrep?.workLogAt < 30000)) return false
      if (fundedFleetMenu(bot, ctx, current)) return false
    }
    const f = { ...current, pinned: s.step, pinCount: s.count || 0 }
    // A hypothetical autonomous candidate cannot borrow a player's castle
    // veto override from an order that happens to be live during the probe.
    const candidateCtx = ctx && ctx.llmOrder && ctx.llmOrder.explicit ? { ...ctx, llmOrder: null } : ctx
    return !!(workSteps().includes(s.step) && goal.MENU[s.step] && goal.MENU[s.step].feasible(f, bot, candidateCtx))
  } catch (_) { return false }
}

// How the step's order ended: bringbase/lead/flat stamp done or a failure
// at their single end points; gone without a stamp since the step began =
// cancelled. A find that never led (nothing found, too deep) = refused.
const END_FIELD = { bring: 'bringEnd', acquire: 'bringEnd', share: 'bringEnd', find: 'leadEnd', flat: 'flatEnd' }
function orderResult(ctx, s, c) {
  if (s.step === 'find' && !c.led) return 'failed:refused'
  const e = ctx[END_FIELD[s.step]]
  if (!e || !(e.at >= c.at)) return 'failed:cancelled'
  return e.outcome === 'done' ? 'done' : 'failed:refused'
}

// Drop what the plan's current step still owns, so a timed-out or replaced
// plan leaves no executor running (codex P2): the bring (counted cancelled,
// as every order drop does), the lead and its far search, the flat (parked,
// like stop), an unconsumed pin.
function release(ctx, o) {
  const s = o && o.cur && o.steps[o.i]
  dropArgs(ctx) // a replaced or timed-out plan drops its args with its executors
  if (!s) return
  if (!ORDER_STEPS[s.step]) {
    if (ctx.taskPlanStep === s.step) ctx.taskPlanStep = null
    return
  }
  if (ctx.bring) {
    try { metrics.bring.inc({ outcome: 'cancelled', kind: ctx.bring.kind || 'block' }) } catch (_) { /* metric best-effort */ }
    ctx.bring = null
    try { require('./behaviours/bring').clearSearchLeg(ctx) } catch (_) { /* leg best-effort */ }
  }
  if (o.cur.search && ctx.pendingSearch === o.cur.search && o.ticker && typeof o.ticker.prepareBring === 'function') o.ticker.prepareBring()
  if (s.step === 'find' && (ctx.lead || ctx.pendingSearch) && o.ticker && typeof o.ticker.clearLead === 'function') o.ticker.clearLead()
  if (s.step === 'flat' && ctx.flat) ctx.flat.parked = true
}

function end(bot, ctx, o, result) {
  if (o) o.aside = null
  if (ctx) ctx.orderAside = null
  if (o.bringGoal && typeof result === 'string' && result.startsWith('failed:')) {
    return replanBring(bot, ctx, o, result)
  }
  // A repeated step that ran some times then ran out of work: say so.
  const cs = o.steps && o.steps[o.i]
  if (typeof result === 'string' && result.startsWith('failed:') && cs && cs.ran > 0) result = `failed:partial ${cs.ran}/${cs.total} ${cs.step}, then ${failReason(result) || 'failed'}`
  if (result !== 'done') release(ctx, o)
  else dropArgs(ctx) // release() already nulled the rest
  // Chooser backoff (qxql.10): a failed plan doubles the wait up to 30 min,
  // done resets it to the floor. Other endings keep the current wait.
  try {
    if (o && typeof o.text === 'string' && o.text.startsWith('choose work:') && ctx) {
      const min = chooseMinMs()
      const cur = typeof ctx.llmChooseWait === 'number' && ctx.llmChooseWait >= 0 ? ctx.llmChooseWait : min
      if ((typeof result === 'string' && result.startsWith('failed:')) || o.failN > 0) ctx.llmChooseWait = Math.min(cur * 2, CHOOSE_WAIT_MAX_MS)
      else if (result === 'done') { ctx.llmChooseWait = min; ctx.llmChooseEp = null }
      else ctx.llmChooseWait = cur
    }
  } catch (_) { /* backoff best-effort */ }
  const n = o.steps.length
  console.log(`llm order end text="${o.text}" result=${result} step=${Math.min(o.i + 1, n)}/${n} dur=${Math.floor((Date.now() - o.at) / 1000)}s`)
  if (ctx.llmOrder === o) ctx.llmOrder = null
  const why = failReason(result)
  if (result === 'done' && o.bringGoal && o.bringGoal.self) unparkTask(ctx, o)
  // h0lo.71: a chooser plan that failed puts its candidates on the episode's
  // tried list, so the stall round picks the next row; it never chats.
  if (o.choose) {
    const ep = (why !== null || o.failN > 0) && ctx.llmChooseEp
    if (ep && Array.isArray(ep.tried)) {
      for (const st of (o.steps || []).slice(0, o.i + 1)) { // only steps it reached
        const id = st.step === 'acquire' ? `need_${st.item}` : st.step
        if (!ep.tried.includes(id)) ep.tried.push(id)
      }
    }
    return
  }
  if (result === 'done' && o.bringGoal && !o.bringGoal.self && !require('./bridge/receipt').enabled()) chatStep(bot, ctx, `attempted to toss ${o.bringGoal.item} near ${o.by}; pickup not verified`)
  else if (result === 'done' && !(o.failN > 0)) chatStep(bot, ctx, `done: ${o.text}`.slice(0, 250))
  else if (result === 'done' || why !== null) chatStep(bot, ctx, countLine(o).slice(0, 250))
}

// h0lo.71: the owner hears what was achieved, in numbers, not why it stopped.
function countLine(o) {
  if (o.cur?.farmPartial) return `${o.text}: partial, ${o.cur.farmPartial}`
  const r = o.bringRoot
  if (r && r.total > 0) return `${o.text}: tossed ${Math.max(0, r.total - Math.max(0, r.remaining))}/${r.total} ${r.item}`
  const cs = o.steps && o.steps[o.i]
  const part = cs && cs.ran > 0 ? `, ${cs.step} ${cs.ran}/${cs.total}` : o.partial ? `, ${o.partial}` : ''
  return `${o.text}: ${o.doneN | 0}/${Math.max(o.n0 | 0, (o.doneN | 0) + 1)} steps done${part}`
}

// h0lo.71: a failed or unstartable step never ends the plan by itself. A
// satisfied one counts done; an owner work step gets one more try; then it
// is skipped and re-checked once after the last step. A bring goal keeps
// its replan path (end -> replanBring).
function skipStep(bot, ctx, o, s, result) {
  if (o.bringGoal) return end(bot, ctx, o, result)
  release(ctx, o)
  // A yard reads lit while abandoned spots (lightSkip) stay dark: not done then.
  if (satisfied(result) && !(s.step === 'light' && Array.isArray(ctx.lightSkip) && ctx.lightSkip.length)) {
    console.log(`llm order step satisfied ${label(s)} why=${failReason(result)}`)
    o.doneN = (o.doneN | 0) + 1
  } else if (!o.choose && !s.retried && !s.recheck && !ORDER_STEPS[s.step] && !(s.fails > 0)) {
    s.retried = true
    ctx.taskPlanStep = s.step
    pinArgs(ctx, o, s)
    o.cur = { at: Date.now(), gen: stepGen(ctx), seen: false, status: null, miss: 0, led: false }
    console.log(`llm order step retry ${s.step} why=${result}`)
    return
  } else {
    o.lastFail = result
    if (s.ran > 0) o.partial = `${s.step} ${s.ran}/${s.total}`
    // An order step's refusal already chatted its reply, a counted step spent
    // its retries: no re-check.
    if (s.recheck || ORDER_STEPS[s.step] || s.fails > 0) o.failN = (o.failN | 0) + 1
    else (o.skipped = o.skipped || []).push({ ...s, recheck: true, doneAt: o.doneN | 0 })
    console.log(`llm order step skip ${label(s)} why=${result}${s.recheck ? ' final' : ''}`)
  }
  o.i++
  o.cur = null
  // The next step (or the plan's end) this tick, so a chooser hands the body
  // back at once. Bounded: every skip advances o.i, re-checks never re-queue.
  if (ctx.llmOrder === o) tick(bot, ctx, Date.now())
}

// a5xy: a self need solved = the stall's blocker is gone; clear the
// watchdog's task park (never an owner park) so the castle resumes now.
function unparkTask(ctx, o) {
  try {
    if (!o.ticker || typeof o.ticker.clearTaskParks !== 'function' || !o.ticker.clearTaskParks()) return
    console.log(`llm order unpark after need ${o.bringGoal.item}`)
  } catch (_) { /* unpark best-effort */ }
}

// Called only at a step boundary, never once per tick. A cancelled or
// replaced order cannot install a late response into the new order.
function replanBring(bot, ctx, o, observation, { currentGoalSelfNeed = false, action = label(o.steps[o.i]) } = {}) {
  const g = o.bringGoal
  if (!g || o.replanning || ctx.llmOrder !== o) return
  // 8hpy.2: a JEV-picked need never asks the LLM; it fails (tried in the episode).
  if (o.jev) { o.bringGoal = null; return end(bot, ctx, o, 'failed:jev need unresolved') }
  // Hard cap: a chooser plan's LLM calls (the choose + every replan) per
  // stall episode. Plans without an episode (owner orders) are unchanged.
  const ep = o.choose ? ctx.llmChooseEp : null
  if (ep) {
    if (ep.llm + ep.replans >= CHOOSE_EP_LLM_MAX) {
      console.log(`llm order episode budget calls=${ep.llm + ep.replans} max=${CHOOSE_EP_LLM_MAX}`)
      o.bringGoal = null
      return end(bot, ctx, o, 'failed:episode llm budget')
    }
    ep.replans++
  }
  release(ctx, o)
  const detail = o.cur && ['bring', 'acquire'].includes(o.steps[o.i]?.step) && ctx.bringEnd && ctx.bringEnd.at >= o.cur.at ? ctx.bringEnd.reason : o.acquireRefusal
  o.acquireRefusal = null
  g.history.push(`${action}: ${observation}${detail ? ` (${detail})` : ''}`.slice(0, 160))
  const signature = `${g.stack.map((x) => `${x.item}:${x.count}`).join('>')}|${action}|${observation}|${inventoryFingerprint(bot)}`
  g.repeats = g.repeats || {}
  g.repeats[signature] = (g.repeats[signature] || 0) + 1
  if (g.repeats[signature] >= 3) {
    // The normal bring resolver may be able to fulfill the player order
    // after the model loops on the root or a nested prerequisite.
    if (currentGoalSelfNeed && !g.self && !g.rootAttempted) {
      const reason = g.stack.length === 1 ? 'root self-need' : 'nested self-need'
      g.stack.length = 1
      o.steps = [{ step: 'bring', item: g.item, count: g.remaining }]
      o.i = 0
      o.cur = null
      o.waitAt = null
      console.log(`llm order fallback step=${label(o.steps[0])} reason=${reason}`)
      return
    }
    o.bringGoal = null
    return end(bot, ctx, o, 'failed:no progress')
  }
  if (g.rounds >= BRING_ROUNDS) {
    o.bringGoal = null
    return end(bot, ctx, o, 'failed:replan limit')
  }
  g.rounds++
  o.cur = null
  o.waitAt = null
  o.replanning = true
  void (async () => {
    let r
    try { r = validateBringPlan(await planOrder(bot, ctx, o.text, undefined, g), g) } catch (err) {
      const msg = String(err && err.message ? err.message : err)
      r = { error: msg.startsWith('llm budget') ? 'budget' : 'model unavailable' }
    }
    const outcome = r.steps ? 'ok' : r.empty ? 'empty' : r.error === 'budget' ? 'budget' : 'invalid'
    try { metrics.llmCalls.inc({ use: 'orders', outcome }) } catch (_) { /* metric best effort */ }
    console.log(`llm order replan by=${o.by} round=${g.rounds} outcome=${outcome} tokens=${r.tokens || '0/0'}${r.steps ? '' : ` err="${String(r.error || (r.empty ? 'empty' : '')).replace(/["\r\n]/g, "'").slice(0, 60)}" stack=${g.stack.map((x) => `${x.item}:${x.count}`).join('>')}`}`)
    if (ctx.llmOrder !== o) return
    o.replanning = false
    if (!r.steps && !r.empty && r.error && !['budget', 'model unavailable'].includes(r.error) && !g.invalidRetried) {
      g.invalidRetried = true // vf8e.25.5: once per goal, still counted in BRING_ROUNDS
      return replanBring(bot, ctx, o, `invalid plan: ${r.error}; ${invalidHint(r.error)}`)
    }
    if (!r.steps) {
      o.bringGoal = null
      return end(bot, ctx, o, 'failed:no further plan')
    }
    o.steps = r.steps
    o.i = 0
    if (!o.choose) try { bot.chat(`trying:${r.steps.map(label).join(', then ')}`.slice(0, 250)) } catch (_) { /* best effort */ }
  })()
}

function heldItem(bot, item) {
  try { return countItems(bot, (name) => name === item) } catch (_) { return 0 }
}

// a5xy: a self need for food/meat or any edible is met by any edible held
// (the food ladder hunts any animal, never smelts cooked_*).
const ACQUIRE_RESOLVERS = ['chest', 'craft', 'ladder']
function craftanyMod() { return require('./behaviours/craftany') }
function isSelfFood(item) {
  const { isFoodRequest, FOOD_NAMES } = require('./behaviours/bringitem')
  return isFoodRequest(item) || FOOD_NAMES.has(item)
}
function heldFor(bot, item, self) {
  if (!self) return heldItem(bot, item)
  try {
    const names = woodNeedNames(bot, item)
    if (names) return countItems(bot, (name) => names.includes(name))
    if (isSelfFood(item)) {
      const { FOOD_NAMES } = require('./behaviours/bringitem')
      return countItems(bot, (name) => FOOD_NAMES.has(name))
    }
  } catch (_) { return 0 }
  return heldItem(bot, item)
}

function inventoryFingerprint(bot) {
  try { return bot.inventory.items().map((i) => `${i.name}:${i.count}`).sort().join(',') } catch (_) { return 'unavailable' }
}

function startStep(bot, ctx, o, s, now) {
  if (o.bringGoal && s.step === 'abandon') {
    const abandoned = o.bringGoal.stack.pop()
    return replanBring(bot, ctx, o, `abandoned prerequisite ${abandoned.item}; reconsider parent`)
  }
  if (o.bringGoal && s.step === 'need') {
    const g = o.bringGoal
    // vf8e.25.6: name which rule refused the need (real haiku re-needed the current goal 6x on "cycle or depth limit").
    const top = g.stack[g.stack.length - 1]
    if (top && top.item === s.item) {
      const playerRoot = g.stack.length === 1 && !g.self
      return replanBring(bot, ctx, o, `cannot add ${s.item}: it is already the current goal; need one missing input of it, or ${playerRoot ? 'bring' : 'acquire'} it`, { currentGoalSelfNeed: true })
    }
    if (g.stack.some((x) => x.item === s.item)) return replanBring(bot, ctx, o, `cannot add ${s.item}: cycle (already on the goal stack)`)
    if (g.stack.length >= BRING_DEPTH) return replanBring(bot, ctx, o, `cannot add ${s.item}: depth limit ${BRING_DEPTH}`)
    if (heldItem(bot, s.item) >= s.count) return replanBring(bot, ctx, o, `already holding ${s.count} ${s.item}`)
    const key = `${s.item}:${s.count}:${inventoryFingerprint(bot)}`
    g.needs = g.needs || []
    if (g.needs.includes(key)) return replanBring(bot, ctx, o, `repeated prerequisite ${s.item} without progress`)
    g.needs.push(key)
    g.stack.push({ item: s.item, count: s.count })
    return replanBring(bot, ctx, o, `need ${s.count} ${s.item}; parent goal retained`)
  }
  const order = ORDER_STEPS[s.step]
  // The shared self-acquisition ladder deliberately yields at night; wait
  // for day here rather than spending every model round on that cancellation.
  if (o.bringGoal && s.step === 'acquire' && bot.time && bot.time.timeOfDay >= 12000) {
    if (o.waitAt == null) o.waitAt = now
    else if (now - o.waitAt > STEP_MS) return end(bot, ctx, o, 'failed:timeout')
    return
  }
  if (!order && nightHold(bot, ctx)) {
    // Wait the night out unpinned, bounded like a running step.
    if (o.waitAt == null) o.waitAt = now
    else if (now - o.waitAt > STEP_MS) return end(bot, ctx, o, 'failed:timeout')
    return
  }
  o.waitAt = null
  if (o.choose && !order && !candidateFeasible(bot, ctx, s)) return skipStep(bot, ctx, o, s, missWhy(bot, ctx, o, s) || 'failed:not possible now')
  o.cur = { at: now, gen: stepGen(ctx), seen: false, status: null, miss: 0, led: false }
  if (order) {
    if (o.bringGoal && s.step === 'bring') o.bringGoal.rootAttempted = true
    // Accepted = the line created (or resumed) its own executor; an
    // unrelated order already running is not this step's (codex P2).
    const before = { bring: ctx.bring, lead: ctx.lead, ps: ctx.pendingSearch, flat: ctx.flat, parked: !!(ctx.flat && ctx.flat.parked) }
    o.feeding = true
    try {
      if (s.step === 'acquire' && o.bringGoal) {
        // a5xy: a self food need (cooked_* included) runs the hunt ladder; heldFor counts any edible
        const foodNeed = o.bringGoal.self && isSelfFood(s.item)
        const itemVariants = o.bringGoal.self ? woodNeedNames(bot, s.item) : null
        // 8hpy.1: deterministic resolvers first, each once per acquire step
        // (any chest that may hold it, craft when a recipe plan exists, then the
        // gather/hunt/mine ladder);
        // the LLM replan runs only after all of them failed.
        const tried = s.tried || (s.tried = [])
        let reply = null
        for (const r of ACQUIRE_RESOLVERS) {
          if (tried.includes(r)) continue
          tried.push(r)
          const short = Math.max(1, s.count - heldFor(bot, s.item, o.bringGoal.self)) // craft only the missing part
          if (r === 'craft' && !craftanyMod().planCraft(bot, ctx, itemVariants || [s.item], short).ok) continue
          reply = o.ticker && o.ticker.setBring({
            name: r === 'ladder' && foodNeed ? 'food' : s.item,
            want: r === 'craft' ? short : s.count,
            by: o.by,
            craftFirst: r === 'craft',
            chestFirst: r === 'chest',
            ...(itemVariants ? { itemVariants } : {}),
          })
          if ((ctx.bring && ctx.bring !== before.bring) || (ctx.pendingSearch && ctx.pendingSearch !== before.ps)) break
        }
        if (o.ticker) console.log(`llm order acquire ${s.item} resolver=${tried[tried.length - 1]} tried=${tried.join(',')}`)
        if (ctx.bring && ctx.bring !== before.bring) ctx.bring.self = true
        else if (ctx.pendingSearch && ctx.pendingSearch !== before.ps) ctx.pendingSearch.self = true
        else if (reply) o.acquireRefusal = String(reply).slice(0, 120)
      } else o.feed(order.chat(s))
    } finally { o.feeding = false }
    const made = (ctx.bring && ctx.bring !== before.bring) || (ctx.lead && ctx.lead !== before.lead) ||
      (ctx.pendingSearch && ctx.pendingSearch !== before.ps) ||
      (ctx.flat && !ctx.flat.parked && (ctx.flat !== before.flat || before.parked))
    if (!made) {
      // Refused (its reply already chatted why: unknown, nothing found, too
      // deep, nothing to share). o.cur dropped first: end() must not
      // release the unrelated order that may be running.
      o.cur = null
      return skipStep(bot, ctx, o, s, 'failed:refused')
    }
    if (ctx.pendingSearch && ctx.pendingSearch !== before.ps) o.cur.search = ctx.pendingSearch
    if (ctx.lead) o.cur.led = true
    return
  }
  if (!ctx.work && o.ticker && typeof o.ticker.work === 'function') o.ticker.work()
  ctx.taskPlanStep = s.step
  pinArgs(ctx, o, s) // rewritten on every work step, so a later step never reads an earlier step's args
}

// The arbiter may replace a finished action after this tick's plan
// observer ran. Preserve its terminal result before the generation moves.
function observeTerminal(ctx, step, status) {
  const order = ctx.llmOrder
  const current = order?.cur
  if (!current || order.steps[order.i]?.step !== step || !isFinished(status) ||
      ctx.stepPick?.step !== step || ctx.stepPick.source !== 'task-plan' ||
      ctx.taskPlanArgs?.step !== step || (!current.seen && current.gen === stepGen(ctx))) return
  current.seen = true
  current.status = status
}

// Every tick (index.js), cheap: no plan, no work.
function tick(bot, ctx, now = Date.now()) {
  const o = ctx && ctx.llmOrder
  if (!o) return
  if (o.choose && !o.explicit && chooserYieldsToQuarry(bot, ctx)) return end(bot, ctx, o, 'quarry-return-owed')
  if (o.choose && !o.explicit && orderedFarmPending(ctx)) {
    if (o.aside && ctx.taskPlanStep === 'rest') ctx.taskPlanStep = null
    return end(bot, ctx, o, 'owner-farm')
  }
  if (o.replanning) return
  const s = o.steps[o.i]
  if (!s) {
    if (o.bringGoal) {
      // next() advanced past the plan. Counted work spent its count but kept the request in total.
      const action = o.steps.map(step => label({ ...step, count: step.total ?? step.count })).join(', then ')
      return replanBring(bot, ctx, o, 'steps ended without a confirmed toss', { action })
    }
    // h0lo.71: a skipped step gets one re-check, once a later step got done
    // (that work may have unblocked it); nothing done since = nothing changed.
    const again = (o.skipped || []).filter((x) => (o.doneN | 0) > x.doneAt)
    o.failN = (o.failN | 0) + (o.skipped || []).length - again.length // not re-checked = not done
    o.skipped = null
    if (again.length) {
      o.steps.push(...again)
      return tick(bot, ctx, now)
    }
    return end(bot, ctx, o, o.doneN > 0 || !o.lastFail ? 'done' : o.lastFail)
  }
  if (!o.cur) return startStep(bot, ctx, o, s, now)
  const c = o.cur
  // A fresh pass would harvest more crops without restoring the last one.
  if (c.farmPartial) return end(bot, ctx, o, 'failed:replant-incomplete')
  if (ctx.paused) return end(bot, ctx, o, 'stop')
  // Step aside between retries (owner 2026-11-13): rest is pinned and walks
  // to ctx.orderAside; arrival or ASIDE_MS re-pins the step for the next try.
  if (o.aside) {
    const bp = bot && bot.entity && bot.entity.position
    const near = bp && Math.hypot(bp.x - o.aside.x, bp.z - o.aside.z) < 3
    if (!near && now < o.aside.until) { ctx.taskPlanStep = 'rest'; return }
    o.aside = null
    ctx.orderAside = null
    ctx.taskPlanStep = s.step
    pinArgs(ctx, o, s)
    o.cur = { at: now, gen: stepGen(ctx), seen: false, status: null, miss: 0, led: false }
    return
  }
  if (!c.held && now - c.at > STEP_MS) { s.retried = true; return skipStep(bot, ctx, o, s, 'failed:timeout') } // h0lo.71: no second STEP_MS try
  const next = () => { o.doneN = (o.doneN | 0) + 1; o.i++; o.cur = null; dropArgs(ctx) }
  // 5v4f-general: a work-step count N runs the step N times (owner prod:
  // "reforest 10" did one cycle and stopped; "counter should work for
  // almost any command"). Order steps (bring/find/flat) own their count
  // (items, radius) and never repeat here; failures never repeat — the
  // honest stop stands. Best-effort: any surprise falls through to next().
  // Owner 2026-11-12: a counted work order tries hard — a failed or
  // unstartable attempt spends one of the count and tries again, and only
  // RETRY_FAILS attempts in a row without a success end the order.
  const retryStep = (why) => {
    try {
      const left = Math.floor(Number(s && s.count))
      if (left >= 2 && s && !ORDER_STEPS[s.step] && (s.fails | 0) + 1 < RETRY_FAILS) {
        s.fails = (s.fails | 0) + 1
        if (!s.total) s.total = left
        s.count = left - 1
        const bp = bot && bot.entity && bot.entity.position
        if (bp) {
          const a = Math.random() * Math.PI * 2
          o.aside = { x: bp.x + Math.cos(a) * ASIDE_DIST, y: bp.y, z: bp.z + Math.sin(a) * ASIDE_DIST, until: now + ASIDE_MS }
          ctx.orderAside = o.aside
          ctx.taskPlanStep = 'rest'
          dropArgs(ctx)
        } else {
          ctx.taskPlanStep = s.step
          pinArgs(ctx, o, s)
        }
        o.cur = { at: now, gen: stepGen(ctx), seen: false, status: null, miss: 0, led: false }
        try { console.log(`llm order step retry ${s.step} left=${s.count} fails=${s.fails} why=${why}${o.aside ? ` aside=${Math.round(o.aside.x)},${Math.round(o.aside.z)}` : ''}`) } catch (_) { /* log best-effort */ }
        return
      }
    } catch (_) { /* fall through to end */ }
    skipStep(bot, ctx, o, s, why)
  }
  const doneStep = () => {
    try { if (s) s.fails = 0 } catch (_) { /* best-effort */ }
    try {
      const left = Math.floor(Number(s && s.count))
      if (left >= 2 && s && !ORDER_STEPS[s.step]) {
        if (!s.total) s.total = left
        s.ran = (s.ran || 0) + 1
        s.count = left - 1
        pinArgs(ctx, o, s) // re-pin carries the decremented count
        // Codex P1: tracking starts WITH the re-pin, not next tick —
        // otherwise goal.decide() can run the repeat invisibly and the
        // next startStep snapshots a finished generation (extra runs,
        // swallowed failures).
        o.cur = { at: now, gen: stepGen(ctx), seen: false, status: null, miss: 0, led: false }
        try { console.log(`llm order step again ${s.step} left=${s.count}`) } catch (_) { /* log best-effort */ }
        return
      }
    } catch (_) { /* fall through to next */ }
    next()
  }
  if (ORDER_STEPS[s.step]) {
    if (orderBusy(ctx)) { if (ctx.lead) c.led = true; return }
    const r = orderResult(ctx, s, c)
    if (s.step === 'bring' && ctx.bringEnd?.at >= c.at && ctx.bringEnd.outcome === 'unverified') {
      return end(bot, ctx, o, 'pickup-unverified')
    }
    if (o.bringGoal && s.step === 'acquire') {
      const have = heldFor(bot, s.item, o.bringGoal.self)
      if (r === 'done' && have >= s.count) {
        o.bringGoal.stack.pop()
        if (!o.bringGoal.stack.length) return end(bot, ctx, o, 'done') // a5xy: self root acquired
        return replanBring(bot, ctx, o, `acquired ${have} ${s.item}; resuming parent`)
      }
      // 8hpy.1: a done without the item = that resolver failed; try the next one
      if (s.tried && ACQUIRE_RESOLVERS.some((x) => !s.tried.includes(x))) { o.cur = null; return }
      return replanBring(bot, ctx, o, `acquire ${s.item} ${r}; inventory has ${have}/${s.count}`)
    }
    if (o.bringGoal && s.step === 'bring' && r === 'done') {
      const e = ctx.bringEnd
      if (require('./bridge/receipt').enabled()) {
        if (e?.by !== o.by || e.received !== o.bringGoal.remaining) return end(bot, ctx, o, 'pickup-unverified')
        o.bringGoal.remaining = 0
        return end(bot, ctx, o, 'done')
      }
      const tossed = e && e.by === o.by ? Math.min(o.bringGoal.remaining, Math.max(0, Number(e.tossed) || 0)) : 0
      o.bringGoal.remaining -= tossed
      o.bringGoal.stack[0].count = o.bringGoal.remaining
      if (o.bringGoal.remaining <= 0) return end(bot, ctx, o, 'done')
      return replanBring(bot, ctx, o, `inventory decreased by ${tossed}; ${o.bringGoal.remaining} still needed, pickup unverified`)
    }
    return r === 'done' ? next() : r === 'failed:refused' ? skipStep(bot, ctx, o, s, r) : end(bot, ctx, o, r)
  }
  if (!ctx.work) return end(bot, ctx, o, 'mode')
  const ours = ctx.step === s.step && (stepGen(ctx) !== c.gen || !isFinished(ctx.stepStatus))
  if (ours) {
    c.seen = true
    c.status = ctx.stepStatus
    if (isFinished(c.status)) return c.status === 'done' ? doneStep() : retryStep(c.status)
    return
  }
  // Left the step and it had finished between two reads.
  if (c.seen && isFinished(c.status)) return c.status === 'done' ? doneStep() : retryStep(c.status)
  if (nightHold(bot, ctx)) {
    // dayReturn emits survival/hostiles only by day. Count each interrupted
    // run once, before the hold clears seen, and let the whole retreat finish.
    if (c.seen && o.choose && !o.explicit && (s.step === 'stockpile' || s.step === 'explore') && process.env.BOT_BODY === 'baritone' &&
        ctx.step === 'gohome' && ctx.stepPick?.source === 'survival' && ctx.stepPick.why === 'hostiles') {
      c.hostileReturns = (c.hostileReturns || 0) + 1
    }
    // Held: no pin (a pending one is withdrawn so the night step wins), no
    // miss, no deadline; the step re-pins when the night ends.
    if (ctx.taskPlanStep === s.step) ctx.taskPlanStep = null
    dropArgs(ctx) // withdrawn with the pin: the night step owns the body now
    c.held = true
    c.seen = false
    return
  }
  if (c.held) {
    // One retry. Treat a second retreat as final for this plan so finishing
    // the next step cannot immediately re-queue the same trip.
    if (c.hostileReturns >= 2) return skipStep(bot, ctx, o, { ...s, recheck: true }, 'failed:hostile-returns')
    if (o.choose && !candidateFeasible(bot, ctx, s)) return skipStep(bot, ctx, o, s, missWhy(bot, ctx, o, s) || 'failed:not possible now')
    c.held = false
    c.at = now
    c.gen = stepGen(ctx)
    c.miss = 0
    ctx.taskPlanStep = s.step
    pinArgs(ctx, o, s) // re-pinned after the night hold
    return
  }
  if (c.seen) {
    // Another step took the body. A retreat (non-MENU ctx.step) re-pins;
    // the goal arbiter re-deciding away (textForce releases a task-plan
    // pick on every text move, `known` flickers every 1-3 s) re-pins only
    // while the step is still feasible, and a flicker never kills a live
    // one (revmux 02/03: a count cap did). A step that RAN and left the menu
    // did its work (rig: light placed 10 torches, unlit went none, the
    // arbiter moved on with no `done` status) = done; one that never ran is
    // the miss path below. ponytail: "left the menu" can also mean "ran out
    // of material" — read the step's own failReason if that lies in prod;
    // vouch llm pins in goal.textForce if the restarts cost.
    if (goal.MENU[ctx.step] && !stillFeasible(bot, ctx, s.step)) return next()
    c.seen = false
    c.gen = stepGen(ctx)
    ctx.taskPlanStep = s.step
    pinArgs(ctx, o, s) // the flicker re-pin carries the args too
    return
  }
  if (ctx.taskPlanStep !== s.step) {
    if (++c.miss >= MISS_TICKS) return retryStep(missWhy(bot, ctx, o, s) || 'failed:not possible now')
    ctx.taskPlanStep = s.step
    pinArgs(ctx, o, s)
  }
}

// Acquisition recipes (idkcraft-6ci5.2): when a bring order hits 'no recipe,
// no source', the refusal branch asks the model ONCE per level for how to get
// the item with the order ladder's own rungs, validates every step against
// the injected capabilities before starting, and recurses for materials the
// ladder cannot serve yet (depth max RECIPE_MAX_DEPTH, per order — nothing is
// stored on ctx, so a new order restarts at 0). Execution lives in
// bringitem.js; this module owns the call, the shape check and the resolve.
// Tokens ride the same use=orders LLM_TOKENS_PER_HOUR cap (brain.llmCall).
const RECIPE_MAX_DEPTH = 5
const RECIPE_MAX_STEPS = 6
const RECIPE_TIMEOUT_MS = 20000
const RECIPE_VERBS = ['craft', 'smelt', 'gather', 'fill', 'mine']

const RECIPE_SYSTEM = 'You turn a Minecraft bring order the bot cannot otherwise fill into an acquisition recipe its order ladder can run. ' +
  'The ladder can: craft <item> at a table (vanilla recipes; inputs held or produced by an earlier step), smelt <item> in a furnace (ore inputs need the right pickaxe), gather logs, colored wool, or saplings (by beating matching tree leaves, e.g. cherry_sapling from cherry_leaves, oak_sapling from oak_leaves) through sub-orders, fill a water_bucket from water with an empty bucket, mine <block> with the right pickaxe. ' +
  'Answer JSON only, no prose: {"materials":["<id>",...],"steps":[{"do":"craft|smelt|gather|fill|mine","item":"<id>"}]}. ' +
  'Steps run in order; every material is held already or produced by an earlier step. ' +
  'Each step yields one unit — repeat a step for more (three smelts for three ingots). ' +
  'The last step makes the ordered item itself. ' +
  'Item names are Minecraft registry ids. Answer {"materials":[],"steps":[]} when no ladder-runnable recipe exists.'

// Model answer -> { recipe } | { error }. Shape only: verb whitelist and
// registry-id shape (the validatePlan precedent); servability is the
// caller's capability check, never the model's claim.
function checkRecipeShape(ans) {
  if (!ans || typeof ans !== 'object') return { error: 'bad recipe' }
  const mats = Array.isArray(ans.materials) ? ans.materials : null
  const steps = Array.isArray(ans.steps) ? ans.steps : null
  if (!mats || !steps) return { error: 'bad recipe' }
  const idOk = (v) => typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v)
  if (!mats.every(idOk)) return { error: 'bad recipe' }
  if (steps.length > RECIPE_MAX_STEPS) return { error: 'bad recipe' }
  if (mats.length > RECIPE_MAX_STEPS) return { error: 'bad recipe' } // same bound: wide answers recurse exponentially
  for (const s of steps) {
    if (!s || typeof s !== 'object') return { error: 'bad recipe' }
    if (!RECIPE_VERBS.includes(s.do)) return { error: 'bad recipe' }
    if (!idOk(s.item)) return { error: 'bad recipe' }
  }
  return { recipe: { materials: mats.slice(), steps: steps.map((s) => ({ do: s.do, item: s.item })) } }
}

// ONE Messages-API call for an acquisition recipe for target. Never throws:
// transport/budget/parse failures come back as { error }. fetchFn injects
// the fake in tests (llmCall defaults to the global fetch).
async function requestRecipe(bot, ctx, target, opts = {}) {
  const t = String(target || '').slice(0, 40)
  const user = `Order from the player: "bring me ${t}"\n\nSituation:\n${situationText(bot, ctx)}\n\nReply with the acquisition recipe.`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException('recipe timeout', 'TimeoutError')),
    (opts && typeof opts.timeoutMs === 'number') ? opts.timeoutMs : RECIPE_TIMEOUT_MS)
  let data
  try {
    const model = process.env.LLM_MODEL || brain.LLM_MODEL
    data = await brain.llmCall({
      use: 'orders',
      apiKey: process.env.ANTHROPIC_API_KEY,
      signal: ac.signal,
      fetchFn: opts && opts.fetchFn,
      body: {
        model,
        ...brain.llmModelConfig(model, 500),
        system: RECIPE_SYSTEM,
        messages: [{ role: 'user', content: user }],
      },
    })
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    return { error: err && err.name === 'TimeoutError' ? 'timeout' : msg.startsWith('llm budget') ? 'budget' : msg.slice(0, 40) }
  } finally {
    clearTimeout(timer)
  }
  const u = (data && data.usage) || {}
  const tokens = `${u.input_tokens | 0}/${u.output_tokens | 0}`
  const textBlock = (data && Array.isArray(data.content) ? data.content : []).find((b) => b && b.type === 'text')
  if (!textBlock && data && data.stop_reason === 'max_tokens') {
    return { error: 'max_tokens', tokens }
  }
  const out = (textBlock && textBlock.text) || ''
  let ans = null
  try { ans = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) } catch (_) { ans = null }
  const shape = checkRecipeShape(ans)
  if (shape.error) return { error: 'invalid' }
  if (shape.recipe.materials.length === 0 && shape.recipe.steps.length === 0) return { error: 'empty' }
  return { recipe: shape.recipe, tokens }
}

// One capability check: 'ok' or { impossible }. Never throws.
function checkStep(caps, bot, ctx, s, made) {
  try {
    const cap = caps[s.do]
    const v = typeof cap === 'function' ? cap(bot, ctx, s.item, made) : { impossible: 'no capability' }
    return v === 'ok' ? 'ok' : v
  } catch (_) { return { impossible: 'capability threw' } }
}

// Resolve the full recipe tree for target: one model call per level.
// Materials resolve first: unknown ones recurse (each its own call,
// depth+1), so their outputs fund the craft steps below. Then every step
// validates against caps BEFORE anything starts (the load-bearing
// validate-before-start: a later impossible step aborts the whole recipe, so
// an earlier valid step never runs alone) — `made` (sub outputs, then each
// validated step in order) covers craft inputs the pack does not hold yet.
// The last step must make the target itself, else the queue would run out
// holding the wrong item. Past the max depth, a material cycle, a blocked
// step, a mismatched end, or a dead call all abort with the chain. An
// opts.alive() predicate (the order still current) stops further calls after
// stop/timeout — the late answer drops anyway. Returns { ok, queue, tokens }
// (the flat execution queue: sub-recipe steps first, then this level's) or
// { fail, ... }. caps: { held(bot, item)->bool,
// craft/smelt/gather/fill/mine(bot, ctx, item, made) -> 'ok' |
// { impossible: reason } }. Never throws.
async function planRecipe(bot, ctx, target, opts = {}) {
  const t = String(target || '').slice(0, 40)
  const depth = (opts && typeof opts.depth === 'number') ? opts.depth : 0
  const chain = Array.isArray(opts && opts.chain) ? opts.chain : []
  const caps = (opts && opts.caps) || {}
  const full = [...chain, t].join('>')
  const log = (outcome, extra) => { try { console.log(`llm recipe target=${t} depth=${depth} chain=${full} outcome=${outcome}${extra || ''}`) } catch (_) { /* log best-effort */ } }
  if (depth >= RECIPE_MAX_DEPTH) { log('depth-refuse'); return { fail: 'depth', chain: [...chain, t] } }
  if (chain.includes(t)) { log('cycle'); return { fail: 'cycle', chain: [...chain, t] } }
  if (opts && typeof opts.alive === 'function') {
    let live = false
    try { live = !!opts.alive() } catch (_) { live = false }
    if (!live) { log('cancelled'); return { fail: 'cancelled', reason: 'cancelled' } }
  }
  let r
  try {
    r = await requestRecipe(bot, ctx, t, opts)
  } catch (err) {
    log('error')
    return { fail: 'error', reason: String((err && err.message) || err).slice(0, 40) }
  }
  const toks = [r.tokens || '0/0']
  if (r.error || !r.recipe) { log(r.error || 'error', ` tokens=${toks[0]}`); return { fail: r.error || 'error', reason: r.error || 'error' } }
  const steps = r.recipe.steps
  if (steps.length > 0) {
    const last = steps[steps.length - 1]
    if (!last || last.item !== t) {
      log('mismatch', ` last=${last && last.do} ${last && last.item} tokens=${toks[0]}`)
      return { fail: 'mismatch', step: last, reason: `recipe makes ${last && last.item}, not ${t}` }
    }
  }
  // Phase 1: every step that needs no funding validates now, before any
  // material spends a model call — a doomed level aborts on the first call.
  for (const s of steps) {
    if (s.do === 'craft') continue
    const v = checkStep(caps, bot, ctx, s, null)
    if (v !== 'ok') {
      log('impossible', ` step=${s.do} ${s.item} tokens=${toks[0]}`)
      return { fail: 'impossible', step: { do: s.do, item: s.item }, reason: String((v && v.impossible) || 'not possible').slice(0, 80) }
    }
  }
  // Phase 2: unknown materials recurse, funding the craft steps below.
  const produced = new Set(steps.map((s) => s.item))
  const queue = []
  for (const m of r.recipe.materials) {
    let held = false
    try { held = !!(typeof caps.held === 'function' && caps.held(bot, m)) } catch (_) { held = false }
    if (held || produced.has(m)) continue
    const sub = await planRecipe(bot, ctx, m, { ...opts, depth: depth + 1, chain: [...chain, t] })
    if (!sub.ok) return sub
    queue.push(...sub.queue)
    toks.push(sub.tokens || '0/0')
  }
  // Phase 3: craft steps validate in order against `made` — sub outputs,
  // then each validated step, counted (a smelt/gather/fill rung yields one
  // unit in recipe execution, so 3 ingots need 3 funding steps, not one).
  const made = new Map()
  for (const s of queue) made.set(s.item, (made.get(s.item) || 0) + 1)
  for (const s of steps) {
    if (s.do !== 'craft') { made.set(s.item, (made.get(s.item) || 0) + 1); continue }
    const v = checkStep(caps, bot, ctx, s, made)
    if (v !== 'ok') {
      log('impossible', ` step=${s.do} ${s.item} tokens=${toks[0]}`)
      return { fail: 'impossible', step: { do: s.do, item: s.item }, reason: String((v && v.impossible) || 'not possible').slice(0, 80) }
    }
    made.set(s.item, (made.get(s.item) || 0) + 1)
  }
  queue.push(...steps)
  const tokens = toks.join('+')
  log('ok', ` steps=${queue.map((s) => `${s.do} ${s.item}`).join(',')} tokens=${tokens}`)
  return { ok: true, queue, tokens }
}

// Status line: the active plan step and its done-when text.
function statusLine(ctx) {
  const o = ctx && ctx.llmOrder
  if (!o) return ctx && ctx.llmAsk ? `plan: asking about "${ctx.llmAsk.text}"` : null
  const s = o.steps[o.i]
  if (!s) return null
  return `plan ${o.i + 1}/${o.steps.length}: ${label(s)}${s.done ? ` (done when ${s.done})` : ''} — for "${o.text}"`
}

module.exports = { yieldChooserExplore, observeTerminal, enabled, ask, cancel, feeding, tick, statusLine, validatePlan, validateBringPlan, stepList, workSteps, skillSteps, installPlan, orderStep, planOrder, ORDER_STEPS, WORK_STEPS, STEP_MS, chooseEnabled, chooseMinMs, planChoose, chooseStepList, shouldChoose, castleActive, rosterOnline, CHOOSE_MAX_STEPS, CHOOSE_MIN_MS_DEFAULT, CHOOSE_WAIT_MAX_MS, HOUSE_CHAIN, expandBuildPlan, siteBuildHere, packPlanks, packCounts, KIT_STEPS, BUILD_BATCH, RECIPE_MAX_DEPTH, RECIPE_MAX_STEPS, RECIPE_TIMEOUT_MS, RECIPE_VERBS, checkRecipeShape, requestRecipe, planRecipe, chooseCandidates, chooseEpisode }
