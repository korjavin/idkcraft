'use strict'

// Leaf thresholds and bounds (idkcraft-oqul.3): values the behaviours read at load
// time. They used to live on goal.js, which loads the behaviours — a
// behaviour destructuring them off a half-loaded goal froze undefined.
// No require here, ever: this module must be safe to load first.

// Hungry or hurt (food recovery uses the same line). hpOnly is for threat
// travel. Food recovery below 8 HP avoids waiting until a fight becomes critical.
const LOW_HP_FOOD = 8
function needsFood(facts, hpOnly) {
  return !!(facts && (facts.health < LOW_HP_FOOD || (!hpOnly && facts.food < 6)))
}

// House budget (epic rw4, two blueprints since jr2.1): NEED_PLANKS is the
// loose-plank target for a NEW (v2) house — 92 walls+roof+partition plus 5
// bedroom floor (1c4), plus the table (4) and door (6) the gather formula
// adds on top, like the v1 budget did (38 + 4 + 6 = 48). Loads stay 14 logs
// (the v1-proven batch): a v2 house takes ~2 full loads. Adopted v1 houses
// keep their old budget via goal.needPlanks(home), so a small repair never
// triggers a v2-sized gather.
const NEED_LOGS = 14
const NEED_PLANKS = 107
const NEED_PLANKS_V1 = 48

// Bounded holds (g0z.4): a castle fetch that found nothing holds like any
// failure, but expires — an owner restock of the castle chest moves no
// fact, so without the expiry an idle bot by the castle never re-looks.
const CASTLEFETCH_RETRY_MS = 5 * 60 * 1000
// A layable partial batch hands back after this long without a gain.
const CASTLEFETCH_LEG_MS = 5 * 60 * 1000
// Same-day park (idkcraft-dlpo): a castlefetch kind that fails this many
// times on the same day parks for the day (counts, not time) — the
// per-kind hold above covers retry timing, this covers give-up. Unparks
// next day or on a bank deposit.
const CASTLEFETCH_PARK_FAILS = 3
// Bounded forage hold (idkcraft-bt8s): a failed forage leg holds like any
// failure, but time-keyed, not text-keyed — known=near/none flips move the
// facts text every few seconds (g0z.12 rig churn, the same mechanism that
// released the castlefetch hold before g0z.15) and would release a text
// hold at once. Explore stays self-advancing (its failures consume the
// point, so holding it would deadlock the spiral); holding forage alone
// pins the pair on explore until the bound passes.
const FORAGE_RETRY_MS = 5 * 60 * 1000
// Failed-build hold (idkcraft-67z3): a failed build re-picks at most once
// per BUILD_RETRY_MS past facts drift — the text-keyed failHolds releases
// every time the wandering rest moves the facts (post-park rig: 19
// build<->rest cycles in ~10 min, the no-site homeless loop). Same-text
// dones stay text-keyed (h9z). no-planks is the routine batch handoff
// (xoj: fail -> craft -> retry) and no-site the chunk-load retry (vmzq.16),
// so only a REPEAT with the same cause holds — structural verdicts pace
// from the first failure.
const BUILD_RETRY_MS = 5 * 60 * 1000
// Idle hold: a step that ran and found nothing workable (failed:idle) yields
// this long unless its own facts word changes (new work returns at once).
const IDLE_RETRY_MS = 3 * 60 * 1000
// Equip's scaffold mark: below this the bot digs more scaffold nearby;
// digging stops here. The castle's stone reserve reads it too (moved from
// equip.js, idkcraft-oqul.11 — the castle->equip edge closed
// craft->castle->equip->craft). equip.js re-exports it.
const SCAFFOLD_LOW = 16
// Crafting-table reach (moved from craft.js, idkcraft-oqul.14 — the
// tablespot leaf reads it without an edge into craft): a table past this
// many blocks is walked to, not used in place.
const TABLE_REACH = 4
const REMEMBERED_DRY_MS = 10 * 60 * 1000

module.exports = { LOW_HP_FOOD, needsFood, NEED_LOGS, NEED_PLANKS, NEED_PLANKS_V1, CASTLEFETCH_LEG_MS, CASTLEFETCH_RETRY_MS, CASTLEFETCH_PARK_FAILS, FORAGE_RETRY_MS, BUILD_RETRY_MS, IDLE_RETRY_MS, SCAFFOLD_LOW, TABLE_REACH, REMEMBERED_DRY_MS }
