'use strict'

// Prometheus metrics, scraped by the host vmagent (compose label
// prometheus.scrape=true). One module-level registry: tests create many
// tickers and simply keep counting into it.
const http = require('node:http')
const client = require('prom-client')

client.collectDefaultMetrics({ prefix: 'idkcraft_bot_' })

const brainRequests = new client.Counter({
  name: 'idkcraft_bot_brain_requests_total',
  help: 'Remote brain calls by source and outcome (ok|timeout|http|invalid|error)',
  labelNames: ['source', 'outcome']
})
const brainDuration = new client.Histogram({
  name: 'idkcraft_bot_brain_request_duration_seconds',
  help: 'Remote brain call latency, failures included',
  labelNames: ['source'],
  buckets: [0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 5]
})
const disagreements = new client.Counter({
  name: 'idkcraft_bot_brain_disagreements_total',
  help: 'Remote brain answer differs from the stub reference',
  labelNames: ['model', 'stub']
})
const routes = new client.Counter({
  name: 'idkcraft_bot_brain_routes_total',
  help: 'Hybrid brain routing: easy = rule FSM only, hard = remote model consulted (reason = hard state)',
  labelNames: ['route', 'reason']
})
const decisions = new client.Counter({
  name: 'idkcraft_bot_decisions_total',
  help: 'Decisions dispatched to the body, by source and action',
  labelNames: ['source', 'action']
})
const tickDuration = new client.Histogram({
  name: 'idkcraft_bot_tick_duration_seconds',
  help: 'Full tick latency (perception + brain + dispatch)',
  labelNames: ['brain_called'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5]
})
const workTickDuration = new client.Histogram({
  name: 'idkcraft_bot_work_tick_stage_duration_seconds',
  help: 'Wall time per tick that reads work facts, including the total tick, fact and castle executor substages, and timer lateness',
  labelNames: ['stage'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10]
})
// CPU is process-wide. Other callbacks can run during an awaited stage;
// chunk_apply measures its synchronous work separately and can overlap it.
const runtimeStage = new client.Counter({
  name: 'idkcraft_bot_runtime_stage_seconds_total',
  help: 'Wall or process CPU seconds during ticker stages or synchronous V2 chunk application',
  labelNames: ['stage', 'clock']
})

function cpuMillis() {
  const { user, system } = process.cpuUsage()
  return (user + system) / 1000
}

function recordStage(stage, wall, cpu) {
  runtimeStage.inc({ stage, clock: 'wall' }, wall / 1000)
  runtimeStage.inc({ stage, clock: 'cpu' }, cpu / 1000)
}

function timeChunkApply() {
  const start = performance.now(), cpu = cpuMillis()
  return () => recordStage('chunk_apply', performance.now() - start, cpuMillis() - cpu)
}

let nextSlowTickLog = 0
let nextSlowDecisionLog = 0
const decisionCalls = new WeakMap()
const SLOW_DECISION_MS = 500
const SLOW_DECISION_INTERVAL_MS = 60_000
const DECISION_CALL_LIMIT = 5
const CASTLE_STAGES = new Set([
  'menu_site', 'progress_read', 'prep_targets', 'fleet_prep_choice',
  'independent_structure', 'side_masonry', 'wall_access'
])

function startDecisionCall(bot, name, awaiting = false) {
  const scope = decisionCalls.get(bot)
  if (!scope || scope.awaiting) return null
  const { calls } = scope
  const start = performance.now()
  if (awaiting) scope.awaiting = true
  return () => {
    const ms = performance.now() - start
    if (awaiting) scope.awaiting = false
    if (calls.length < DECISION_CALL_LIMIT) {
      calls.push({ name, ms })
      return
    }
    let shortest = 0
    for (let i = 1; i < calls.length; i++) {
      if (calls[i].ms < calls[shortest].ms) shortest = i
    }
    if (ms > calls[shortest].ms) calls[shortest] = { name, ms }
  }
}

// Attribute model waits to the decision without collecting unrelated
// scans from callbacks that run on the same bot while the request is pending.
function startDecisionWait(bot, name) {
  return startDecisionCall(bot, name, true)
}

function measureDecision(bot, name, read) {
  const end = startDecisionCall(bot, name)
  try { return read() } finally { end?.() }
}

function startTickTiming(lateMs, bot) {
  const start = performance.now()
  let at = start, cpu = cpuMillis(), stage = 'prelude'
  const totals = new Map()
  const scope = bot && start >= nextSlowDecisionLog ? { calls: [], awaiting: false } : null
  function releaseDecision() {
    if (scope && decisionCalls.get(bot) === scope) decisionCalls.delete(bot)
  }
  function accumulate(name, wallMs, cpuMs) {
    const sum = totals.get(name) || { wall: 0, cpu: 0 }
    sum.wall += wallMs
    sum.cpu += cpuMs
    totals.set(name, sum)
  }
  function enter(next) {
    const end = performance.now(), used = cpuMillis()
    const wallMs = end - at, cpuMs = used - cpu
    if (stage.startsWith('facts:')) {
      recordStage('facts', wallMs, cpuMs)
      accumulate('facts', wallMs, cpuMs)
    } else {
      recordStage(stage, wallMs, cpuMs)
    }
    accumulate(stage, wallMs, cpuMs)
    at = end
    cpu = used
    if (scope) {
      if (next === 'decision') decisionCalls.set(bot, scope)
      else if (stage === 'decision') releaseDecision()
    }
    stage = next
  }
  return {
    enter,
    releaseDecision,
    measureCastle(name, read) {
      if ((stage !== 'facts:castle' && stage !== 'executor') || !CASTLE_STAGES.has(name)) return read()
      const outer = stage === 'executor' ? 'executor:castle' : stage
      const begin = performance.now(), used = cpuMillis()
      try { return read() } finally {
        // Nested timings feed the histogram and slow log without advancing
        // the outer tick stage clock or counting toward the runtime totals.
        accumulate(`${outer}:${name}`, performance.now() - begin, cpuMillis() - used)
      }
    },
    finish() {
      enter(null)
      const decision = totals.get('decision')
      if (scope && decision?.wall >= SLOW_DECISION_MS && at >= nextSlowDecisionLog) {
        nextSlowDecisionLog = at + SLOW_DECISION_INTERVAL_MS
        // Inclusive wall times can overlap, for example a scan within a feasibility probe.
        const top = scope.calls.sort((a, b) => b.ms - a.ms).map(({ name, ms }) => `${name}=${Math.round(ms)}`)
        console.log(`slow decision wallMs=${Math.round(decision.wall)} callsMs=[${top.join(' ')}]`)
      }
      if (lateMs != null) runtimeStage.inc({ stage: 'timer_late', clock: 'wall' }, lateMs / 1000)
      if (totals.has('facts')) {
        workTickDuration.observe({ stage: 'tick' }, (at - start) / 1000)
        if (lateMs != null) workTickDuration.observe({ stage: 'timer_late' }, lateMs / 1000)
        for (const [name, sum] of totals) {
          if (name === 'facts' || name.startsWith('facts:') || name.startsWith('executor:castle:')) {
            workTickDuration.observe({ stage: name }, sum.wall / 1000)
          }
        }
      }
      if (Math.max(at - start, lateMs || 0) < 1000 || at < nextSlowTickLog) return
      nextSlowTickLog = at + 15000
      const ms = [...totals].map(([name, s]) => `${name}=${Math.round(s.wall)}/${Math.round(s.cpu)}`)
      console.log(`slow tick wallMs=${Math.round(at - start)} lateMs=${Math.round(lateMs || 0)} stagesMs(wall/cpu)=[${ms.join(' ')}]`)
    }
  }
}

const events = new client.Counter({
  name: 'idkcraft_bot_events_total',
  help: 'Body events: death, respawn, reflex_swing, spawn',
  labelNames: ['event']
})
const vitals = new client.Gauge({
  name: 'idkcraft_bot_state',
  help: 'Latest perception facts (health, food, distance_to_player, hostile_distance, nearby_hostiles, player_visible)',
  labelNames: ['fact']
})

const online = new client.Gauge({
  name: 'idkcraft_bot_online',
  help: '1 while the bot is joined; it leaves an empty server (BOT_LEAVE_AFTER_MS)'
})
const autonomous = new client.Gauge({
  name: 'idkcraft_bot_autonomous',
  help: '1 while autonomous mode keeps the bot working with nobody online'
})
const searchDuration = new client.Histogram({
  name: 'idkcraft_bot_search_duration_seconds',
  help: 'findBlocks scan latency per radius stage (amb staged search)',
  labelNames: ['radius'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2]
})

function setVitals(state) {
  for (const f of ['bot_health', 'bot_food', 'distance_to_player', 'hostile_distance', 'nearby_hostiles']) {
    const v = state && state[f]
    if (typeof v === 'number' && Number.isFinite(v)) vitals.set({ fact: f }, v)
    else vitals.remove({ fact: f })
  }
  vitals.set({ fact: 'player_visible' }, state && typeof state.distance_to_player === 'number' ? 1 : 0)
}

function serve(port) {
  http.createServer(async (req, res) => {
    if (req.url !== '/metrics') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': client.register.contentType })
    res.end(await client.register.metrics())
  }).listen(port, () => console.log(`metrics on :${port}/metrics`))
}

const bring = new client.Counter({
  name: 'idkcraft_bot_bring_total',
  help: 'Bring-me orders by outcome (done|refused|cancelled) and kind (block|food)',
  labelNames: ['outcome', 'kind']
})
const workerJobs = new client.Counter({
  name: 'idkcraft_bot_worker_jobs_total',
  help: 'Worker delegations by kind (bore|walk) and outcome (done|fallback|cancelled)',
  labelNames: ['kind', 'outcome']
})
const goalSteps = new client.Counter({
  name: 'idkcraft_bot_goal_steps_total',
  help: 'Goal step choices by step and choice source (laya|jev|only-option|goal-fsm|fsm-fallback)',
  labelNames: ['step', 'source']
})
const stepStaleCompletions = new client.Counter({
  name: 'idkcraft_bot_step_stale_completion_total',
  help: 'Async step completions dropped because the step changed since the op started (oqul.7); step = the current step',
  labelNames: ['step']
})
const idleSeconds = new client.Counter({
  name: 'idkcraft_bot_idle_seconds_total',
  help: 'Standing seconds by reason class (h0lo.1): a small fixed set plus undeclared-<source>',
  labelNames: ['reason']
})
const goalStep = new client.Gauge({
  name: 'idkcraft_bot_goal_step',
  help: 'Current goal step timeline (1 on the running step, 0 elsewhere)',
  labelNames: ['step']
})
const goalDisagreements = new client.Counter({
  name: 'idkcraft_bot_goal_disagreements_total',
  help: 'Model step choice differs from the FSM reference',
  labelNames: ['model', 'fsm']
})
const goalChoiceDuration = new client.Histogram({
  name: 'idkcraft_bot_goal_choice_duration_seconds',
  help: 'Step-choice latency (model calls only; brain_request_duration_seconds stays the overall per-source latency)',
  labelNames: ['source'],
  buckets: [0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 5]
})
// Escalation ladder (owner direction): every fallback from a consulted model
// to the FSM reserve is an escalation event. ef3 adds higher levels.
const escalation = new client.Counter({
  name: 'idkcraft_bot_escalation_total',
  help: 'Escalation events by level transition and reason',
  labelNames: ['from', 'to', 'reason']
})
const light = new client.Counter({
  name: 'idkcraft_bot_light_total',
  help: 'Torch lighting by op (crafted batches|placed torches|charcoal smelted)',
  labelNames: ['op']
})
const gearForged = new client.Counter({
  name: 'idkcraft_bot_gear_forged_total',
  help: 'Blacksmith forges at the table by piece and owner (self|owner); first-seen ts is the time-to-piece (ipn.5)',
  labelNames: ['piece', 'owner']
})
const gearGiven = new client.Counter({
  name: 'idkcraft_bot_gear_given_total',
  help: 'Finished owner pieces handed over by channel (toss = deliver to an online player, bank = stockpile to the home chest); mirrors the gear ledger exactly, toss includes death-forgiven losses (ipn.5)',
  labelNames: ['piece', 'channel']
})
const recover = new client.Counter({
  name: 'idkcraft_bot_recover_total',
  help: 'Recovery menu (ef3 stuck episodes) by primitive, choice source and outcome (chosen|done|failed|gave-up)',
  labelNames: ['action', 'source', 'outcome']
})
// Generated skills (idkcraft-vf8e.2): terminal runs only, BOT_SKILLS=1.
const skillRuns = new client.Counter({
  name: 'idkcraft_bot_skill_runs_total',
  help: 'Sandboxed skill runs by skill and outcome (done|failed|skill-timeout|skill-error)',
  labelNames: ['skill', 'outcome']
})
// Task executive (idkcraft-vmzq.2/.3): progress invariant gauges per task
// (castle|house). stall_seconds is the wall time since progress; stall_total
// counts L1/L2/L3 escalations by task and level.
const taskProgress = new client.Gauge({
  name: 'idkcraft_bot_task_progress',
  help: 'Task done cells by task (castle place cells, house placed cells)',
  labelNames: ['task']
})
const taskTotal = new client.Gauge({
  name: 'idkcraft_bot_task_total',
  help: 'Task total cells by task',
  labelNames: ['task']
})
const taskStallSeconds = new client.Gauge({
  name: 'idkcraft_bot_task_stall_seconds',
  help: 'Seconds since task progress by task (active task only, else 0)',
  labelNames: ['task']
})
const taskStallTotal = new client.Counter({
  name: 'idkcraft_bot_task_stall_total',
  help: 'Task stall escalations by task and level (L1 = honest line, L2 = park, L3 = day latch)',
  labelNames: ['task', 'level']
})
// Stall-point planner (idkcraft-vmzq.5): plan resolutions by answer — a
// menu step the executive forces one-shot, or park (rule-based fallback).
const taskPlanTotal = new client.Counter({
  name: 'idkcraft_bot_task_plan_total',
  help: 'Stall-point plan resolutions by answer (menu step or park)',
  labelNames: ['answer']
})
// Goal watchdog (idkcraft-vmzq.21): fast JEV rounds by goal kind, model
// choice (menu step, park, or none on failure) and resolution source
// (jev|single|timeout|http|invalid). One increment per `goal watchdog` line.
const goalWatchdogTotal = new client.Counter({
  name: 'idkcraft_bot_goal_watchdog_total',
  help: 'Goal watchdog rounds by kind, choice and source',
  labelNames: ['kind', 'choice', 'source']
})
// LLM guardrails (idkcraft-vf8e.5): every Anthropic call goes through
// brain.js llmCall(); tokens from the response usage, calls by outcome
// (ok|timeout|http|invalid|error|budget). No prices: cost is read in the console.
const llmTokens = new client.Counter({
  name: 'idkcraft_bot_llm_tokens_total',
  help: 'Anthropic Messages API tokens by direction (in|out) and use (planner|orders|skill)',
  labelNames: ['dir', 'use']
})
const llmCalls = new client.Counter({
  name: 'idkcraft_bot_llm_calls_total',
  help: 'Anthropic Messages API calls by use and outcome (budget = skipped, LLM_TOKENS_PER_HOUR spent)',
  labelNames: ['use', 'outcome']
})
const scars = new client.Counter({
  name: 'idkcraft_bot_scars_total',
  help: 'Terrain-scar cells ledgered (mhv0.1) by cause: dig | blast',
  labelNames: ['cause']
})
module.exports = { client, llmTokens, llmCalls, scars, online, autonomous, searchDuration, routes, brainRequests, brainDuration, disagreements, decisions, tickDuration, events, bring, workerJobs, goalSteps, stepStaleCompletions, idleSeconds, goalStep, goalDisagreements, goalChoiceDuration, escalation, recover, skillRuns, light, gearForged, gearGiven, taskProgress, taskTotal, taskStallSeconds, taskStallTotal, taskPlanTotal, goalWatchdogTotal, setVitals, serve, startTickTiming, timeChunkApply, startDecisionCall, startDecisionWait, measureDecision }
