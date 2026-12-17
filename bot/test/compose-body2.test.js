'use strict'
// idkcraft-neuc.19: prod body2 ran with the bridge mod disabled because
// compose never passed BARITONE_API=1 (the rig boot in stuck-run.sh /
// client.sh does). Without it start.sh keeps the API-less standalone jar,
// BridgeMod logs "standalone Baritone has no Java API", the mod ws never
// opens, and bot2 loops on "bridge waiting for the body". The worker
// service must stay on the standalone jar (no BARITONE_API).
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const compose = fs.readFileSync(path.join(__dirname, '..', '..', 'docker-compose.yml'), 'utf8')

function serviceBlock (name) {
  const start = compose.indexOf(`\n  ${name}:`)
  assert.notEqual(start, -1, `service ${name} missing`)
  const rest = compose.slice(start + 1)
  const end = rest.search(/\n  \S/)
  return end === -1 ? rest : rest.slice(0, end)
}

describe('docker-compose body2 wiring (idkcraft-neuc.19)', () => {
  it('body2 passes BARITONE_API=1 so start.sh swaps in the API jar and the bridge mod enables', () => {
    assert.match(serviceBlock('body2'), /BARITONE_API:\s*"1"/)
  })

  it('the worker service stays on the standalone jar (no BARITONE_API)', () => {
    assert.doesNotMatch(serviceBlock('baritone'), /BARITONE_API/)
  })
})

describe('docker-compose body2 heap default (idkcraft-e4p4)', () => {
  const startSh = fs.readFileSync(path.join(__dirname, '..', '..', 'baritone', 'start.sh'), 'utf8')

  it('body2 defaults BODY_JVM_ARGS to -Xmx1500m (the bead evidence is the body JVM, not Node)', () => {
    assert.match(serviceBlock('body2'), /BODY_JVM_ARGS:.*-Xmx1500m/)
  })

  it('the -Xmx fits inside the body2 cap with headroom for non-heap JVM + socat', () => {
    const xmx = Number(serviceBlock('body2').match(/-Xmx(\d+)m/)[1])
    const cap = Number(serviceBlock('body2').match(/mem_limit:.*:-(\d+)m/)[1])
    assert.ok(cap - xmx >= 800, `headroom ${cap - xmx}m under the ${cap}m cap`)
  })

  it('the worker keeps todays JVM (no BODY_JVM_ARGS on the baritone service)', () => {
    assert.doesNotMatch(serviceBlock('baritone'), /BODY_JVM_ARGS/)
  })

  it('node-only bot2 service carries no BODY_JVM_ARGS', () => {
    assert.doesNotMatch(serviceBlock('bot2'), /BODY_JVM_ARGS/)
  })

  it('start.sh defaults the body2 heap to -Xmx1500m, body2-only, explicit value wins', () => {
    assert.match(startSh, /-Xmx1500m/)
    assert.match(startSh, /\[\s*"\$\{BARITONE_API:-\}"\s*=\s*1\s*\] && \[ -z "\$\{BODY_JVM_ARGS:-\}" \]/)
  })
})

describe('docker-compose legacy v1/swarm removal (idkcraft-4s5f.1)', () => {
  const repoRoot = path.join(__dirname, '..', '..')
  const envExample = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8')
  const expectedServices = ['baritone', 'body2', 'body3', 'body4', 'body5', 'bot2', 'bot3', 'bot4', 'bot5', 'mc']

  it('deletes commented and active v1 bot and swarm1..32 stanzas, anchors, and idle commands', () => {
    assert.doesNotMatch(compose, /^\s*#?\s*bot:/m)
    assert.doesNotMatch(compose, /^\s*#?\s*swarm\d+:/m)
    assert.doesNotMatch(compose, /&swarm\b|\*swarm\b/)
    assert.doesNotMatch(compose, /swarm idle: BOT_SWARM_I/)
  })

  it('deletes swarm helper grants and obsolete v1/swarm env provisioning while keeping the -1 sentinel', () => {
    assert.doesNotMatch(compose, /BOT_SWARM_N|BOT_SWARM_PREFIX|BOT_SWARM_MEM_LIMIT|SWARM_CONTAINER_PREFIX/)
    assert.doesNotMatch(compose, /stone_pickaxe/)
    assert.doesNotMatch(envExample, /^(BOT_CONTAINER_NAME|BOT_BODY|BOT_SWARM_N|BOT_SWARM_PREFIX|BOT_SWARM_MEM_LIMIT)=/m)
    assert.match(serviceBlock('bot2'), /BOT_SWARM_I:\s*"-1"/)
  })

  it('preserves active fleet services, bodies, volumes, server and owner grants', () => {
    for (const svc of expectedServices) assert.ok(serviceBlock(svc), svc)
    assert.match(serviceBlock('mc'), /WHITELIST:\s*\$\{WHITELIST:-/)
    assert.match(serviceBlock('mc'), /OPS:\s*\$\{OPS:-\}/)
    assert.match(serviceBlock('mc'), /RCON_CMDS_ON_CONNECT:/)
    assert.match(serviceBlock('bot2'), /OWNER_USERNAME:\s*\$\{OWNER_USERNAME:-\}/)
    assert.match(compose, /\nvolumes:\n[\s\S]*?\n  bot-memory:[\s\S]*?\n  baritone-auth:\n    name: idkcraft-baritone-auth\b/)
  })

  it('renders identical services and fleet env whether BOT_SWARM_N is unset or 33', (t) => {
    const { spawnSync } = require('node:child_process')
    const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' })
    if (probe.status !== 0) return t.skip('docker compose CLI unavailable')

    function render (extraEnv) {
      const env = { ...process.env }
      delete env.BOT_SWARM_N
      delete env.BOT_SWARM_PREFIX
      Object.assign(env, extraEnv)
      const args = ['compose', '-f', path.join(repoRoot, 'docker-compose.yml'), '--env-file', path.join(repoRoot, '.env.example')]
      const svcs = spawnSync('docker', [...args, 'config', '--services'], { cwd: repoRoot, env, encoding: 'utf8' })
      assert.equal(svcs.status, 0, svcs.stderr)
      const cfg = spawnSync('docker', [...args, 'config', '--format', 'json'], { cwd: repoRoot, env, encoding: 'utf8' })
      assert.equal(cfg.status, 0, cfg.stderr)
      const parsed = JSON.parse(cfg.stdout)
      const fleetEnv = {}
      for (const name of ['bot2', 'bot3', 'bot4', 'bot5']) {
        fleetEnv[name] = parsed.services[name].environment
      }
      return {
        services: svcs.stdout.trim().split(/\r?\n/).sort(),
        fleetEnv,
      }
    }

    const unset = render({})
    const swarm33 = render({ BOT_SWARM_N: '33' })
    assert.deepEqual(unset.services, expectedServices)
    assert.deepEqual(swarm33.services, expectedServices)
    assert.deepEqual(swarm33.fleetEnv, unset.fleetEnv)
    for (const name of ['bot2', 'bot3', 'bot4', 'bot5']) {
      assert.equal(unset.fleetEnv[name].BOT_SWARM_I, '-1')
      assert.equal(Object.hasOwn(unset.fleetEnv[name], 'BOT_SWARM_N'), false)
      assert.equal(Object.hasOwn(unset.fleetEnv[name], 'BOT_SWARM_PREFIX'), false)
    }
  })
})
