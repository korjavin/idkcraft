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
  farm: require('./farm'),
  farmbuild: require('./farmbuild'),
  deliver: require('./deliver'),
  stockpile: require('./stockpile'),
  gear: require('./gear'),
  retreat: retreatMod.retreat,
  pillar: retreatMod.pillar,
  digin: retreatMod.digin,
  // Recovery primitives (ef3): one BEHAVIOURS line each, like goal steps.
  bank_step: (bot, ctx) => recover.run(bot, ctx),
  pillar_up: (bot, ctx) => recover.run(bot, ctx),
  dig_up: (bot, ctx) => recover.run(bot, ctx),
  water_up: (bot, ctx) => recover.run(bot, ctx),
  waterfall_up: (bot, ctx) => recover.run(bot, ctx),
  dig_pillar: (bot, ctx) => recover.run(bot, ctx),
  dig_step: (bot, ctx) => recover.run(bot, ctx),
  hop_step: (bot, ctx) => recover.run(bot, ctx),
  sidestep: (bot, ctx) => recover.run(bot, ctx),
  dig_through: (bot, ctx) => recover.run(bot, ctx),
  wait: (bot, ctx) => recover.run(bot, ctx),
  call_player: (bot, ctx) => recover.run(bot, ctx),
}

module.exports = { BEHAVIOURS }
