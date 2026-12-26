'use strict'

// The BEHAVIOURS table (idkcraft-oqul.3): action name -> handler. Moved out
// of src/index.js so goal.registered() reads it without an edge into the
// main file; index.js re-exports this same object (identity preserved —
// tests and registration mutate/compare it).
const fightMod = require('./fight')
const retreatMod = require('./retreat')
const bringMod = require('./bring')
const flatMod = require('./flat')
const homeMod = require('./home')
const castleMod = require('./castle')
const recover = require('./recover')
const build = require('./build')
const acquireMod = require('./acquire')
const { acquireCellMaterial } = acquireMod
require('./bringitem').setAcquireSource(acquireMod) // h0lo.75: bring's acquire fallback

function runRecovery(bot, ctx) {
  const rec = ctx.recovery
  if (process.env.BOT_BODY === 'baritone' && rec?.action && !rec.planHold && !rec.st &&
      !['waterfall_up', 'water_up'].includes(rec.action) && require('./water-obstacle').clear(bot, ctx, rec)) return
  return recover.run(bot, ctx)
}

const BEHAVIOURS = {
  fight: fightMod,
  follow: require('./follow'),
  roam: require('./roam'),
  lead: require('./lead'),
  gather: require('./gather'),
  bring: bringMod,
  flat: flatMod,
  craft: require('./craft'),
  equip: require('./equip'),
  rest: require('./rest'),
  gohome: homeMod.gohome,
  stay: homeMod.stay,
  shelter: homeMod.shelter,
  comehome: homeMod.comehome,
  gocastle: require('./gocastle'),
  // Acquire depends on build helpers, so wire acquisition at dispatch.
  build: (bot, ctx, target, state) => build(bot, ctx, target, state, acquireCellMaterial),
  castle: castleMod,
  castlefetch: require('./castlefetch'),
  bank: require('./bank'),
  sitebed: require('./sitebed'),
  beds: require('./beds'),
  light: require('./light'),
  explore: require('./explore'),
  fun: require('./fun'),
  forage: require('./forage'),
  foodRecovery: require('./food-recovery').run,
  chestSearch: require('./chestsearch'),
  reforest: require('./reforest'),
  tidy: require('./tidy'),
  heal: require('./heal'),
  carpet: require('./carpet').run,
  farm: (bot, ctx) => ctx.stepPick?.feed ? require('./nearby-feed').run(bot, ctx) : require('./farm')(bot, ctx),
  farmbuild: require('./farmbuild'),
  deliver: require('./deliver'),
  stockpile: require('./stockpile'),
  gear: require('./gear'),
  retreat: retreatMod.retreat,
  pillar: retreatMod.pillar,
  digin: retreatMod.digin,
  // Recovery primitives (ef3): one BEHAVIOURS line each, like goal steps.
  bank_step: runRecovery,
  pillar_up: runRecovery,
  dig_up: runRecovery,
  water_up: runRecovery,
  waterfall_up: runRecovery,
  dig_pillar: runRecovery,
  dig_step: runRecovery,
  hop_step: runRecovery,
  sidestep: runRecovery,
  dig_through: runRecovery,
  wait: runRecovery,
  call_player: runRecovery,
}

module.exports = { BEHAVIOURS }
