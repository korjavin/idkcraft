'use strict'

const { goals } = require('mineflayer-pathfinder')
const { clearGoal, issueGoal } = require('./behaviours/util')
const fight = require('./behaviours/fight')
const { nextStepGen } = require('./step')

const SAFE_DISTANCE = 12
const ESCAPE_STALL_MS = 4000
const ATTACK_TIMEOUT_MS = 20000
const ESCAPE_OFFSETS = [0, -Math.PI / 3, Math.PI / 3]

function installChat(bot, username) {
  let send
  let timer
  bot.once('login', () => {
    send = bot.chat.bind(bot)
    bot.chat = () => {}
  })
  bot.on('chat', (speaker, message) => {
    if (!send || timer || speaker.toLowerCase() === (bot.username || username).toLowerCase() ||
        !/^(?:hi|хай)[!.]?$/iu.test(message.trim())) return
    timer = setTimeout(() => {
      timer = null
      send('Хай')
    }, 2000)
    timer.unref()
  })
  bot.once('end', () => {
    clearTimeout(timer)
    send = null
  })
}

function installDefense(bot, ctx, now = Date.now) {
  bot.on('entityHurt', (victim, source) => {
    if (victim !== bot.entity || source?.type !== 'player' || source === victim) return
    const at = now()
    if (ctx.playerDefense?.attacker !== source) {
      ctx.playerDefense = { attacker: source, progressAt: at, route: 0 }
      console.log(`player defense retreat attacker=${source.id}`)
    }
    ctx.playerDefense.hitAt = at
  })
  bot.on('death', () => { ctx.playerDefense = null })
  bot.on('spawnReset', () => { ctx.playerDefense = null })
}

async function strike(bot, ctx, episode) {
  if (episode.striking) return
  episode.striking = true
  try {
    const attacker = episode.attacker
    if (!bot.heldItem?.name?.endsWith('_sword')) await fight.equipGear(bot)
    if (ctx.playerDefense !== episode || attacker.isValid === false) return
    await bot.lookAt(attacker.position.offset(0, (attacker.height || 1.8) * 0.8, 0), true)
    if (ctx.playerDefense === episode && attacker.isValid !== false &&
        bot.entity.position.distanceTo(attacker.position) <= fight.SWING_RANGE) bot.attack(attacker)
  } catch (err) {
    console.log(`player defense attack failed: ${err.message}`)
  } finally {
    episode.striking = false
  }
}

function defend(bot, ctx, now) {
  const episode = ctx.playerDefense
  if (!episode) return null
  const { attacker } = episode
  const pos = bot.entity.position
  const target = attacker.position
  const distance = target ? pos.distanceTo(target) : Infinity
  if (attacker.isValid === false || distance >= SAFE_DISTANCE || now - episode.hitAt >= ATTACK_TIMEOUT_MS) {
    ctx.playerDefense = null
    if (ctx.lastGoalKey.startsWith('player-defense:')) clearGoal(bot, ctx)
    return null
  }

  if (!episode.anchor) nextStepGen(ctx)
  if (!episode.fighting) {
    let escapeKey = `player-defense:escape:${attacker.id}:${episode.route}`
    if (!episode.anchor || pos.distanceTo(episode.anchor) >= 0.75) {
      episode.anchor = pos.clone()
      episode.progressAt = now
    }
    if (ctx.lastGoalKey === escapeKey &&
        (ctx.lastPathStatus === 'noPath' || now - episode.progressAt >= ESCAPE_STALL_MS)) {
      episode.route++
      episode.progressAt = now
      escapeKey = `player-defense:escape:${attacker.id}:${episode.route}`
      episode.fighting = episode.route >= ESCAPE_OFFSETS.length
      if (episode.fighting) console.log(`player defense retaliate attacker=${attacker.id} routes=${episode.route}`)
    }
    if (!episode.fighting) {
      if (ctx.lastGoalKey !== escapeKey) {
        const angle = Math.atan2(pos.z - target.z, pos.x - target.x) + ESCAPE_OFFSETS[episode.route]
        episode.progressAt = now
        ctx.lastPathStatus = 'none'
        issueGoal(bot, ctx, new goals.GoalNear(
          Math.floor(pos.x + SAFE_DISTANCE * Math.cos(angle)), Math.floor(pos.y),
          Math.floor(pos.z + SAFE_DISTANCE * Math.sin(angle)), 2), escapeKey, false)
      }
      return 'flee'
    }
  }

  if (distance <= fight.SWING_RANGE) {
    clearGoal(bot, ctx)
    void strike(bot, ctx, episode)
  } else {
    const key = `player-defense:fight:${attacker.id}`
    if (ctx.lastGoalKey !== key) issueGoal(bot, ctx, new goals.GoalFollow(attacker, 2), key, true)
  }
  return 'fight'
}

module.exports = { installChat, installDefense, defend }
