'use strict'

// Single source of truth for chat commands (idkcraft-kae): name/aliases,
// usage, one-line description, example. handleChat (index.js) keeps its
// logic and only wires 'help' plus the 'find me' usage hint to this table,
// so the game reply — not README — is the list to maintain.

// Minecraft chat caps a message at 256 chars: the 'help' overview must fit
// one line, spilling onto 'help 2' etc. only when commands outgrow it.
const CHAT_LIMIT = 256

const COMMANDS = [
  { names: ['follow me'], usage: 'follow me', what: 'locks onto you and follows', example: 'follow me' },
  { names: ['stop'], usage: 'stop', what: 'parks the bot in place until called', example: 'stop' },
  { names: ['lead anyway'], usage: 'lead anyway', what: 'walks to a deep find that was only announced', example: 'lead anyway' },
  { names: ['go work', 'free'], usage: 'go work', what: 'releases the bot to work on its own goal', example: 'go work' },
  { names: ['come home', 'go home'], usage: 'come home', what: 'walks home and waits in the common room', example: 'come home' },
  { names: ['go castle'], usage: 'go castle', what: 'walks to the castle entrance and waits', example: 'go castle' },
  { names: ['status'], usage: 'status', what: 'reports what the bot does, who chose it and why, what blocks it', example: 'status' },
  { names: ['find me'], usage: 'find me <block>', what: 'finds the nearest block within 48 blocks and leads you there', example: 'find me iron' },
  { names: ['build here'], usage: 'build here', what: 'moves the house site next to you and builds there. Bots automatically carpet free floors in finished homes and castles using stored carpets or pairs of matching wool', example: 'build here' },
  { names: ['build sheep farm'], usage: 'build sheep farm at X Y Z', what: 'builds one shared 9x9 pasture from its northwest corner at feet level. Bots breed sheep with wheat and shear them alive', example: 'build sheep farm at 12 65 -9' },
  { names: ['build farm'], usage: 'build farm', what: 'builds a farm near the castle or house: a barn with a chest, a fenced pen with a gate, and a watered field, then brings animals into the pen with their food; says progress when one exists', example: 'build farm' },
  { names: ['castle adopt', 'castle adapt'], usage: 'castle adopt [N]', what: 'V2 finds a nearby castle, sets it as home and parks repairs. Optional N hints at growth (0..200%)', example: 'castle adopt 10' },
  { names: ['build castle', 'castle'], usage: 'build castle [N] | castle [stop|go|repair|tidy|forget|upgrade]', what: 'N adds 0..200% per dimension (200 triples it). Castle shows progress, stop/go pause/resume, repair fixes, tidy cleans, forget drops it, upgrade adds stairs', example: 'build castle' },
  { names: ['castle tidy'], usage: 'castle tidy', what: 'visits the castle to clear debris and check for damage', example: 'castle tidy' },
  { names: ['lighthouse tidy'], usage: 'lighthouse tidy', what: 'clears debris at the lighthouse and can revisit a verified nearby fleet tower while keeping the adopted castle', example: 'lighthouse tidy' },
  { names: ['build lighthouse', 'lighthouse'], usage: 'build lighthouse [24..96] | lighthouse [stop|go|repair|tidy|forget]', what: 'builds a tall striped lighthouse with a lantern room and a beacon on top (my castle waits aside until it is done)', example: 'build lighthouse 48' },
  { names: ['repair'], usage: 'repair', what: 'castle repair: restores missing cells, fills floor holes, clears interior clutter (any castle, finished or not)', example: 'repair' },
  { names: ['bring me'], usage: 'bring me <item> [count]', what: 'delivers items from packs and chests or gathers them. For wool, bots get or craft shears and keep sheep alive', example: 'bring me coal 5' },
  { names: ['bring me food', 'bring me meat', 'bring me something to eat'], usage: 'bring me food [count]', what: 'brings stocked food or hunts other animals and leaves sheep alive', example: 'bring me food 3' },
  { names: ['make', 'craft'], usage: 'make me a <tool>', what: 'makes a stone tool from pack or chest (iron only when asked) and equips it', example: 'make me a stone hoe' },
  { names: ['autonomous'], usage: 'autonomous on|off', what: 'stay and work with nobody online (free brain only)', example: 'autonomous on' },
  { names: ['share'], usage: 'share', what: 'hands over everything carried except tools, weapons, armour and 32 support blocks', example: 'share' },
  { names: ['deforest'], usage: 'deforest [radius]', what: 'cuts trees in a square with radius 1–64 and stores the crafted planks in chests', example: 'deforest 8' },
  { names: ['demolish'], usage: 'demolish <radius>', what: 'clears everything in a square from your feet upward, including builds (radius 4–64), and stores drops', example: 'demolish 4' },
  { names: ['tidy'], usage: 'tidy [radius [at x z]]', what: 'removes floating tree remnants, dry brush, loose debris and supports, levels small bumps and caps pits with dirt (default 8, max 16)', example: 'tidy 8' },
  { names: ['patch'], usage: 'patch <radius> [at x z]', what: 'covers dry pits up to 12x12 and 32 blocks deep with a solid dirt surface. Repairs short gaps in raised ground and leaves open trenches alone (radius 1–64)', example: 'patch 4' },
  { names: ['flat', 'make flat', 'flatten'], usage: 'flat [radius] [x z]', what: 'fills holes and shaves bumps around you (or around column x z) to level ground', example: 'flat 16' },
  { names: ['reforest'], usage: 'reforest [count]', what: 'beats nearby leaves and plants the saplings, count times (deterministic, no LLM call)', example: 'reforest 3' },
  { names: ['farm', 'go farm'], usage: 'farm [count]', what: 'tills soil, plants seeds, harvests wheat and carries it to sheep, count times (deterministic, no LLM call)', example: 'farm 3' },
  { names: ['help'], usage: 'help [command]', what: 'lists commands, or explains one in detail', example: 'help find me' },
  { names: ['brain'], usage: 'brain [laya|jev|off]', what: 'switches the remote brain, or reports it', example: 'brain laya' },
  // vf8e.6: listed only with BOT_LLM_ORDERS on (flag-off help is unchanged).
  { names: ['plan'], usage: 'plan <order>', what: 'asks the LLM to plan any order from the bot\'s steps (unknown orders plan by themselves too)', example: 'plan light up the house', on: () => require('./llm-orders').enabled() },
  // vf8e.17: always listed — deterministic, no LLM call.
  { names: ['do'], usage: 'do <step> [count]', what: 'runs one work or skill step now as a one-step plan (deterministic, no LLM call)', example: 'do light' },
  // vf8e.4: listed only with BOT_SKILLS on.
  { names: ['skills'], usage: 'skills [off]', what: 'shows the generated skills state; off takes them off the menus until restart', example: 'skills off', on: () => require('./skills').enabled(process.env) },
]

// The commands help shows now: an entry with on() only while it is on.
function visibleCommands() {
  return COMMANDS.filter((c) => !c.on || c.on())
}

// Exact alias match first, then a single prefix match ('help find' -> the
// find me entry). Ambiguous or unknown topics return null.
function lookupCommand(topic) {
  const t = String(topic || '').toLowerCase().trim()
  if (!t) return null
  const cmds = visibleCommands()
  const exact = cmds.find((c) => c.names.some((n) => n === t))
  if (exact) return exact
  const prefixed = cmds.filter((c) => c.names.some((n) => n.startsWith(t)))
  return prefixed.length === 1 ? prefixed[0] : null
}

function detailLine(cmd) {
  return `${cmd.names[0]}: ${cmd.usage} — ${cmd.what}. Try: ${cmd.example}`
}

// Overview pages: flat alias names packed greedily into CHAT_LIMIT lines.
// Page 1 carries the details pointer (or the 'help 2' pointer when there
// are more pages); later pages are headed 'help N'. Packing reserves the
// longest head ('help NNN: ') plus tail (' — say help <command> ...'), so a
// finished line never exceeds CHAT_LIMIT even on overflow pages.
const PAGE_OVERHEAD = 43
function helpPages() {
  const names = visibleCommands().flatMap((c) => c.names)
  const pages = []
  let cur = []
  let len = 0
  for (const n of names) {
    const add = (cur.length ? 2 : 0) + n.length
    if (cur.length && len + add > CHAT_LIMIT - PAGE_OVERHEAD) {
      pages.push(cur)
      cur = []
      len = 0
    }
    cur.push(n)
    len += cur.length === 1 ? n.length : add
  }
  if (cur.length) pages.push(cur)
  return pages.map((p, i) => {
    const head = i === 0 ? '' : `help ${i + 1}: `
    const tail = i < pages.length - 1
      ? ` — say help ${i + 2} for more`
      : ' — say help <command> for details'
    return head + p.join(', ') + tail
  })
}

// 1-based overview page text, or null when the page does not exist.
function helpReply(page) {
  const pages = helpPages()
  if (!Number.isInteger(page) || page < 1 || page > pages.length) return null
  return pages[page - 1]
}

module.exports = { COMMANDS, CHAT_LIMIT, visibleCommands, lookupCommand, detailLine, helpPages, helpReply }
