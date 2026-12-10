#!/bin/sh
# CASTLE-RIG (idkcraft-vmzq.20): unattended-build throughput harness — reset
# a disposable world copy, boot Paper, flatten a pad, order `build castle`
# with an empty kit, run N minutes, print ONE verdict line:
#   castle <laid>/<total> in <min> min, flips=<n>, deaths=<n>, top-steps=<...>, top-fail=<...>
# --terrain <class> (h0lo.11, or CASTLE_TERRAIN; CASTLE_PAD=natural at a
#   given spot): no pad flattening, the spot from terrain-spots.json
#   (forest|mountain|shore|cave|plains); manual/nightly, never a merge gate.
#   Every verdict carries idle=<s> idle-top=<reason:s,...> (the idle meter).
# Usage: sh castle-rig.sh [--night] [--terrain <class>] [mins]   (default 6; CASTLE_MINS also
#   works; gate runs pass 30+ explicitly). --night (idkcraft-ek69, or
#   CASTLE_NIGHT=1) runs the natural cycle from time 0 at window open: easy
#   + 2 phantoms over the bot each nightfall, peaceful each dawn, one
#   `CASTLE-RIG night <n>:` verdict per night (deaths, sheltered).
#   --night prod (idkcraft-neuc.65.2, or CASTLE_NIGHT=prod): the same
#   nights under prod conditions from window open — easy all window (no
#   phantoms, no peaceful dawn: day deaths count), fall damage on, world
#   spawn 150 from the pad; keep_inventory stays true (prod reads true;
#   CASTLE_KEEP_INVENTORY=0 drops the kit on death instead);
#   the verdict adds day-deaths=<d>, kitless=<deaths with sword=0>.
# Env: PRODWORLD (default /Users/iv/Projects/.idkcraft-prodworld),
#   CASTLE_RIG_ID (''/0 default, a-z, or auto over CASTLE_SLOTS "0 a b c"),
#   CASTLE_LOCK (default /tmp/idkcraft-castle-rig.lock), CASTLE_LOCK_WAIT,
#   CASTLE_TAG, CASTLE_PAD ("x,z"), CASTLE_PADSPOT ("x,z", pins the pad probe
#   pick — controlled pairs set it on both legs), CASTLE_OUT, CASTLE_LOG, CASTLE_DAYLOCK=0
#   to run the natural day/night cycle instead of locked day,
#   CASTLE_KIT (empty|seeded|junk|valuables|stairs|blast — seeded pre-fills cobble/planks/
#   tools so a 6-min window measures laying, not fetching; junk is vmzq.38's
#   prod pack: 36/36 granite/diorite/andesite/sand/mob junk, no pickaxe, no
#   cobble; valuables is vmzq.39's 36/36 never-dropped ores/tools/wood, no
#   stone/dirt, with a pick, chests and a table; stairs is g0z.48's upgrade
#   kit: the v3 stairs count in cobble stairs + stone pick/sword + bread;
#   blast is g0z.51's self-source kit: 5 raw iron + coal + cobble + a stone
#   kit + bread — the finished block is NOT carried, the ladder smelts and
#   crafts it; pair with CASTLE_SEED=complete +
#   CASTLE_SEED_DECOR_EXCEPT=blast_furnace (ladder measured alone);
#   woodmix is szr1's prod mixed pack: 1 oak log + 1 oak plank, stone
#   pick/sword + bread, no table — pair with CASTLE_REPAIR=planks,
#   CASTLE_SEED (''|complete — g0z.33: complete rcon-places the whole v2
#   castle (1722/1722 + beds + table) on the pad instead of ordering one,
#   the bot adopts it as its residence (memory home kind=castle) and the
#   verdict reports per night entered/slept/shelter/deaths/dawn-exit; run
#   with --night 68 for the 3-night acceptance),
#   CASTLE_NIGHT_HOME (''|house|peer|apron, needs CASTLE_SEED=complete — g0z.59:
#   apron = g0z.63: peer without BOT_CASTLE_PEER (a swarm helper), the
#   unbuilt house in the castle apron, verdict adds apron-litter=<n>;
#   house = after adoption an unbuilt parked house site on the pad corner
#   is the home, the castle must still cover the nights; peer = the castle
#   lives only in a peer memory file read via BOT_CASTLE_PEER, v2's path),
#   CASTLE_BARE (1 = neuc.65.3: no order, no seed — the guide only chats
#   `autonomous on`; pair with --night for the no-castle, no-house nights),
#   CASTLE_HOUSE (''|clean|bump|pit|gallery, needs CASTLE_BARE=1 — neuc.65.2: a built
#   v2 house with a bed on the pad is the home; bump = bedrock behind the
#   door, so gohome fails cannot-reach-home; the night adds one
#   `CASTLE-RIG house-bump night <n>:` line (shelter spot's door distance,
#   PASS = 8+ and 0 deaths) and the verdict bump=<pass>/<n>; pit = neuc.65.6:
#   the doorstep is a 6-deep stone crater (prod v2 10-16's creeper hole);
#   gallery = neuc.65.6.1: the house on a 1-block crust over a 6-deep void,
#   doorstep + one floor cell gone, a west ramp back up (prod's terrain);
#   --night prod's verdict adds falls=<server fall-death messages>),
#   CASTLE_SILL (''|dirt — z591: with CASTLE_HOUSE, natural dirt under the
#   standing door instead of the planks sill, so the build swaps it; lqgo:
#   with CASTLE_SEED=complete the same under the castle gate door),
#   CASTLE_BODY (''|baritone — g0z.56: the builder runs on the v2 Baritone
#   body, client image BARITONE_IMAGE, default client.sh tree-hash tag),
#   CASTLE_REPAIR (''|wood|nowood|planks|prkh, needs CASTLE_SEED=complete — g0z.56:
#   after adoption knock out 22 plan cells (12 fence, the door, 4 wall,
#   3 torches, 2 stairs), wood = 16 oak_log in the castle chest, nowood =
#   an empty chest and every log within 72 cleared, planks = the nowood
#   clearing plus 48 oak_planks in the castle chest (szr1); prkh = the
#   fence-and-torch knock (12 fence + 3 torch) with the planks chest and
#   clearing (idkcraft-prkh: stone comes mid-run via CASTLE_REKNOCK while
#   the quarry is dead); the guide chats `castle repair`; the verdict adds
#   repair=<relaid>/22@<s>, regress=<n> after the full relay, nowood@<s>
#   (the shortfall status) and stoneheld@<s> (first parked stone fetch)),
#   CASTLE_QUARRY (''|dead, needs CASTLE_SEED=complete — idkcraft-prkh:
#   water-fill every quarry/pit probe column + sweep exposed stone, so all
#   stone legs fail fast),
#   CASTLE_CHESTWATER (''|1, needs CASTLE_SEED=complete — idkcraft-6fc1: deep
#   water columns across the gate-approach walkway (the spawn stands clear),
#   so the v2 chest walk crosses broken water; pair with CASTLE_REPAIR=prkh),
#   CASTLE_REKNOCK (comma plan kinds, needs CASTLE_SEED=complete —
#   idkcraft-prkh: knocked out mid-run once the torch fetch fails, e.g.
#   stone),
#   CASTLE_LITTER (''|1, needs CASTLE_SEED=complete — g0z.61: after adoption
#   30 litter items (yard pillars incl. a window tower, moat bridge cells,
#   pillars 2..14 out) + 5 player structures; the verdict adds
#   litter=<swept>/30@<s>, player=<intact>/5, regress=<n> and a
#   `CASTLE-RIG litter: PASS|FAIL` line (>= 27 by 15 min, 5/5, no regress)),
#   CASTLE_START ("dx,dy,dz" off the site SW corner, needs CASTLE_SEED=complete
#   — g0z.58: after adoption the builder lands in a 1x2 air pocket there;
#   prod's g0z.55 tunnel start is "50,-5,31"; the verdict adds start=,
#   escaped@<s>, home@<s> (first second in the castle interior) and
#   regress=<n> over the whole window), CASTLE_START_CELL (''|cobble|planks
#   — walls the pocket in a 3x4x3 shell marked the bot's own + a stone
#   pickaxe, a self-enclosed cell: v2 pathing hard-bans both kinds),
#   CASTLE_APRON_DIFF (1 = g0z.64, needs CASTLE_SEED=complete: the apron box
#   is cloned under the site after the start spot and diffed at the end;
#   the verdict adds apron-throwaway=<dirt/castle stone among them>, apron-new=<cells air at the snapshot, solid now, off
#   plan>(<names>), apron-changed=<n> — catches v2 Baritone placements,
#   which never reach placedByBot),
#   CASTLE_SEED_VERSION (''|1|2|3, default '' = current — g0z.48: the
#   blueprint version the CASTLE_SEED=complete castle is seeded as; 2 seeds
#   a v2 castle and the guide chats `castle upgrade` after adoption, so the
#   window measures the stairs relay — pair with CASTLE_KIT=stairs, read
#   upgrade=<facing-ok>/<total>@<phase> on the verdict),
#   CASTLE_SEED_DECOR_EXCEPT (''|comma decor kinds, default '' = no decor
#   seeded — g0z.51: with CASTLE_SEED=complete, seed every decor cell placed
#   EXCEPT these kinds, so one ladder is measured without the gauntlet (the
#   IDLE_DEATH shape: its sand/wool legs walked 85+ out and drowned the
#   drift it measures); unknown kinds fail the run before the window),
#   CASTLE_IDLE (1 = 6x7.24 idle-alone oracle: implies CASTLE_SEED=complete,
#   no order, nobody online; the verdict adds idle-maxdist/idle-miny/
#   idle-underground-s, yard-litter=N (g0z.44: own blocks in the fence band,
#   placedByBot + rcon readback) and a `CASTLE-RIG idle: PASS|FAIL` line —
#   FAIL on maxdist > 200, not home (no sample within 80 in the last 5 min), miny < the surface floor, yard-litter > 0, any
#   death or a FAIL night),
#   CASTLE_IDLE_DEATH (N > 0 = 6x7.25, needs CASTLE_IDLE=1: clear + kill the
#   bot once after N min, respawn with an empty kit 225 blocks from home
#   toward world spawn (prod 10-09 geometry), decor seeded too; that death is not judged,
#   tracking resumes back inside the leash and a never-back run FAILs;
#   keep N early in day 1 — dusk is ~10 min in),
#   CASTLE_SAND (1 = g0z.38: a sand patch beside the pad; with
#   CASTLE_SEED=complete the verdict adds panes=<laid>/44 and
#   upper-fence=<laid>/109 (g0z.45)),
#   CASTLE_BLOCKED (0 = none; N > 0 seeds N blocked plan cells after the
#   order — protected oak logs + a foreign chest, vmzq.27's stall mix),
#   CASTLE_BURY / CASTLE_BURY_AFTER (vmzq.37: N > 0 buries the bot pickless
#   N below the pad after M min; the verdict adds surfaced/resumed seconds;
#   CASTLE_BURY_NOWOOD=1 also clears the wood: the hand staircase only),
#   CASTLE_PIT / CASTLE_PIT_AFTER (vmzq.47: N > 0 leads the bot past the
#   site box after M min, builds an open N-deep stone pit around it (it
#   falls in) with a pick + 19 dirt, refusing every placement near/below
#   the rim with the prod 'still air' text; the verdict adds
#   pit=escaped/resumed seconds;
#   CASTLE_PIT_REFUSE=0 keeps placements working: the pillar control),
#   CASTLE_PIT_GOAL=level forces pit stuck goals level (the i4wm repro),
#   CASTLE_PIT_SHAPE=corner|hall picks the hollow (i4wm corner/hall repro),
#   CASTLE_TICK_RATE (neuc.60; CASTLE_TICKRATE is the old name: 1 = server
#   untouched, the default; N > 1 runs /tick rate N — literal ticks/sec,
#   20 = normal, 60 = 3x — and [mins] become GAME minutes: wall =
#   mins * 20 / N; the verdict adds tick=, game= (rcon gametime) and
#   cells/game-min; no speedup on either body above 20 — README),
#   CASTLE_COMPONENT (''|mine|lay — neuc.60: a component rig, default 10
#   min; lay = CASTLE_KIT=lay, a full-stock kit: cells laid per game
#   minute; mine = CASTLE_KIT=pick, 3 stone picks and nothing to lay:
#   blocks banked per game minute inside stone fetch legs; one extra
#   `<kind>-rate` verdict line judged against component-baseline.json;
#   [mins] < 10 is a DIAG leg: loud start line, rate printed unjudged),
#   RIG_PLANNER (jev|laya|llm|stub, default jev — the real JEV; llm = the
#   vhlb.2 LLM planner, key ANTHROPIC_API_KEY or stash
#   secrets/minecraft/anthropic-api-key; the jev key comes from
#   TYPESAFE_API_KEY or, when unset, the stash secrets/jev-api-key, never
#   printed), GOAL_WATCHDOG_MS / GOAL_COMMIT_MS (pass through when set),
#   CASTLE_INIT_MEMORY/CASTLE_MAX_MEMORY (JVM heap, default 512M/768M),
#   CASTLE_VIEW_DISTANCE/CASTLE_SIM_DISTANCE (default 6/4).
# Exit: 0 = measured (even 0 laid — the line says so), 1 = CASTLE_IDLE FAIL,
#   2 = environment/setup failure, 130 = interrupted (never a pass).
# INT/TERM/EXIT (idkcraft-ek69) kill every descendant (server client, node,
# tee), docker rm -f this slot's container and drop the lock: the next run
# on the slot starts without manual cleanup.
# The pristine snapshot (world/world.tar) is only ever READ (tar -xf); a
# sha move fails the run (exit 2) so runs stay comparable. Acceleration
# caveat: the bot ticks on wall-clock seconds and neither body follows a
# faster server (measured neuc.60: v2 lays 24.2 cells/game-min at 20, 9.4
# at 40, 4.6 at 60) — the safe rate is 20; gates run untouched.
# One castle run per rig (own containers/ports/locks, so a castle run and a
# stuck run can share the box): container idk-castle[-<id>], host port
# 25581 + letter index (a=25582, b=25583), data under
# $PRODWORLD/castle-rigs/<id>/ (seeded once from replay-data/paper-base
# minus world/ and logs/; rm -rf it to reseed).
set -e
LOCKBASE="${CASTLE_LOCK:-/tmp/idkcraft-castle-rig.lock}"
RIG_ID="${CASTLE_RIG_ID:-}"
[ "$RIG_ID" = 0 ] && RIG_ID=
RIG_LOCK="$LOCKBASE${RIG_ID:+-$RIG_ID}"
rig_release() { # only ever remove a lock this process wrote
  [ "$(cat "$RIG_LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$RIG_LOCK"
  return 0
}
rig_try() { # $1 = lock dir; 0 = taken (a dead holder's lock is reclaimed)
  mkdir "$1" 2>/dev/null && return 0
  _hp="$(cat "$1/pid" 2>/dev/null || true)"
  if [ -n "$_hp" ] && ! kill -0 "$_hp" 2>/dev/null; then
    echo "rig lock: stale (holder pid $_hp dead) — reclaiming"
    mv "$1" "$1.stale.$$" 2>/dev/null && rm -rf "$1.stale.$$"
    mkdir "$1" 2>/dev/null && return 0
  fi
  return 1
}
if [ "${RIG_LOCK_HELD:-}" != 1 ]; then
  _auto=; if [ "$RIG_ID" = auto ]; then _auto=1; _slots="${CASTLE_SLOTS:-0 a b c}"; else _slots="${RIG_ID:-0}"; fi
  _waited=0
  while :; do
    for _s in $_slots; do
      [ "$_s" = 0 ] && _s=
      RIG_ID="$_s"; RIG_LOCK="$LOCKBASE${RIG_ID:+-$RIG_ID}"
      rig_try "$RIG_LOCK" || continue
      if [ -n "$_auto" ] && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "idk-castle${_s:+-$_s}"; then
        echo "rig ${_s:-0}: idk-castle${_s:+-$_s} still running without a lock — next slot"
        rmdir "$RIG_LOCK"; continue
      fi
      break 2
    done
    if [ "$_waited" -ge "${CASTLE_LOCK_WAIT:-0}" ]; then
      echo "rig busy: $RIG_LOCK held by pid ${_hp:-?} (slots: $_slots) — one run per rig (CASTLE_LOCK_WAIT=<secs> to wait, CASTLE_RIG_ID=auto|<a-z> for another rig)"; exit 2
    fi
    sleep 5; _waited=$((_waited + 5))
  done
  echo $$ > "$RIG_LOCK/pid"
  trap rig_release EXIT
  trap 'exit 130' INT TERM
elif [ "$RIG_ID" = auto ]; then
  echo "RIG_LOCK_HELD=1 needs a concrete CASTLE_RIG_ID, not auto"; exit 2
fi
case "$RIG_ID" in ''|[a-z]) ;; *) echo "CASTLE_RIG_ID must be one letter a-z, 0 or auto (got '$RIG_ID')"; exit 2 ;; esac
NIGHT="${CASTLE_NIGHT:-0}"
if [ "${1:-}" = --night ]; then NIGHT=1; shift; if [ "${1:-}" = prod ]; then NIGHT=prod; shift; fi; fi
# h0lo.11: --terrain <class> builds on unflattened ground at a terrain-spots.json spot.
if [ "${1:-}" = --terrain ]; then [ -n "${2:-}" ] || { echo "--terrain needs a class"; exit 2; }; CASTLE_TERRAIN="$2"; shift 2; fi
case "${CASTLE_TERRAIN:-}" in ''|forest|mountain|shore|cave|plains) export CASTLE_TERRAIN="${CASTLE_TERRAIN:-}" ;; *) echo "CASTLE_TERRAIN: want forest|mountain|shore|cave|plains, got '$CASTLE_TERRAIN'"; exit 2 ;; esac
[ -z "$CASTLE_TERRAIN" ] || grep -q "\"$CASTLE_TERRAIN\": *\[" "$(dirname "$0")/terrain-spots.json" || { echo "CASTLE_TERRAIN: no spot recorded for '$CASTLE_TERRAIN' in terrain-spots.json (find it once with the pad probe)"; exit 2; }
[ $# -le 1 ] || { echo "usage: castle-rig.sh [--night] [--terrain <class>] [mins] (--night prod: prod nights; got: $*)"; exit 2; }
case "$NIGHT" in 0|1|prod) ;; *) echo "CASTLE_NIGHT: want 0|1|prod, got '$NIGHT'"; exit 2 ;; esac
case "${CASTLE_HOUSE:-}" in '') ;; clean|bump|pit|gallery) [ "${CASTLE_BARE:-}" = 1 ] || { echo "CASTLE_HOUSE needs CASTLE_BARE=1"; exit 2; } ;; *) echo "CASTLE_HOUSE: want ''|clean|bump|pit|gallery, got '$CASTLE_HOUSE'"; exit 2 ;; esac
COMPONENT="${CASTLE_COMPONENT:-}"
case "$COMPONENT" in
  '') ;;
  lay) CASTLE_KIT="${CASTLE_KIT:-lay}" ;;
  mine) CASTLE_KIT="${CASTLE_KIT:-pick}" ;;
  *) echo "CASTLE_COMPONENT: want ''|mine|lay, got '$COMPONENT'"; exit 2 ;;
esac
[ -z "$COMPONENT" ] || [ -z "${CASTLE_SEED:-}${CASTLE_IDLE:-}" ] || { echo "CASTLE_COMPONENT orders a castle: no CASTLE_SEED/CASTLE_IDLE"; exit 2; }
_mdef=6; [ -n "$COMPONENT" ] && _mdef=10
MINS="${1:-${CASTLE_MINS:-$_mdef}}"
case "$MINS" in ''|*[!0-9]*) echo "mins: want a positive integer, got '$MINS'"; exit 2 ;; esac
[ "$MINS" -ge 1 ] || { echo "mins: want a positive integer, got '$MINS'"; exit 2; }
# 6x7.26: a component window under the 10-min baseline window is a DIAG leg
# (the replay prints the rate unjudged); the 10-min default is the gate.
DIAG=; if [ -n "$COMPONENT" ] && [ "$MINS" -lt 10 ]; then
  DIAG=1; echo "DIAG leg: $MINS game-min $COMPONENT component — diagnosis only, NOT a gate verdict"
fi
export CASTLE_DIAG="$DIAG"
KIT="${CASTLE_KIT:-empty}"
case "$KIT" in empty|seeded|junk|valuables|stairs|blast|woodmix|lay|pick) ;; *) echo "CASTLE_KIT: want empty|seeded|junk|valuables|stairs|blast|woodmix|lay|pick, got '$KIT'"; exit 2 ;; esac
SEED="${CASTLE_SEED:-}"
case "$SEED" in ''|complete) ;; *) echo "CASTLE_SEED: want ''|complete, got '$SEED'"; exit 2 ;; esac
SEED_VERSION="${CASTLE_SEED_VERSION:-}"
case "$SEED_VERSION" in ''|1|2|3) ;; *) echo "CASTLE_SEED_VERSION: want ''|1|2|3, got '$SEED_VERSION'"; exit 2 ;; esac
case "${CASTLE_REPAIR:-}" in ''|wood|nowood|planks|prkh) ;; *) echo "CASTLE_REPAIR: want ''|wood|nowood|planks|prkh, got '$CASTLE_REPAIR'"; exit 2 ;; esac
case "${CASTLE_QUARRY:-}" in ''|dead) ;; *) echo "CASTLE_QUARRY: want ''|dead, got '$CASTLE_QUARRY'"; exit 2 ;; esac
case "${CASTLE_CHESTWATER:-}" in ''|1) ;; *) echo "CASTLE_CHESTWATER: want ''|1, got '$CASTLE_CHESTWATER'"; exit 2 ;; esac
[ -z "${CASTLE_CHESTWATER:-}" ] || [ "$SEED" = complete ] || { echo "CASTLE_CHESTWATER needs CASTLE_SEED=complete"; exit 2; }
[ -z "${CASTLE_REPAIR:-}" ] || [ "$SEED" = complete ] || { echo "CASTLE_REPAIR needs CASTLE_SEED=complete"; exit 2; }
case "${CASTLE_LITTER:-}" in ''|1) ;; *) echo "CASTLE_LITTER: want ''|1, got '$CASTLE_LITTER'"; exit 2 ;; esac
[ -z "${CASTLE_LITTER:-}" ] || [ "$SEED" = complete ] || { echo "CASTLE_LITTER needs CASTLE_SEED=complete"; exit 2; }
case "${CASTLE_START_CELL:-}" in ''|cobble|planks) ;; *) echo "CASTLE_START_CELL: want ''|cobble|planks, got '$CASTLE_START_CELL'"; exit 2 ;; esac
[ -z "${CASTLE_START:-}${CASTLE_START_CELL:-}" ] || { [ -n "${CASTLE_START:-}" ] && [ "$SEED" = complete ]; } || { echo "CASTLE_START(_CELL) needs CASTLE_START and CASTLE_SEED=complete"; exit 2; }
IDLE="${CASTLE_IDLE:-}"
case "$IDLE" in ''|0) IDLE= ;; 1) SEED=complete ;; *) echo "CASTLE_IDLE: want ''|0|1, got '$IDLE'"; exit 2 ;; esac
IDLE_DEATH="${CASTLE_IDLE_DEATH:-0}"
case "$IDLE_DEATH" in ''|*[!0-9]*) echo "CASTLE_IDLE_DEATH: want minutes >= 0, got '$IDLE_DEATH'"; exit 2 ;; esac
[ "$IDLE_DEATH" = 0 ] || [ -n "$IDLE" ] || { echo "CASTLE_IDLE_DEATH needs CASTLE_IDLE=1"; exit 2; }
BLOCKED="${CASTLE_BLOCKED:-0}"
case "$BLOCKED" in ''|*[!0-9]*) echo "blocked: want an integer 0..16, got '$BLOCKED'"; exit 2 ;; esac
{ [ "$BLOCKED" -ge 0 ] && [ "$BLOCKED" -le 16 ]; } || { echo "blocked: want an integer 0..16, got '$BLOCKED'"; exit 2; }
TICKRATE="${CASTLE_TICK_RATE:-${CASTLE_TICKRATE:-1}}"
case "$TICKRATE" in ''|*[!0-9]*) echo "tickrate: want an integer 1..100, got '$TICKRATE'"; exit 2 ;; esac
{ [ "$TICKRATE" -ge 1 ] && [ "$TICKRATE" -le 100 ]; } || { echo "tickrate: want an integer 1..100, got '$TICKRATE'"; exit 2; }
if [ "$TICKRATE" -gt 20 ]; then
  echo "tickrate [$TICKRATE]: neither body follows a server above 20 tps (neuc.60, README) — [mins] are game minutes; expect fewer cells per game minute, not a speedup"
fi
RIG_PLANNER="${RIG_PLANNER:-jev}"
case "$RIG_PLANNER" in jev|laya|llm|stub) ;; *) echo "RIG_PLANNER: want jev|laya|llm|stub, got '$RIG_PLANNER'"; exit 2 ;; esac
export RIG_PLANNER
if [ "$RIG_PLANNER" = jev ] && [ -z "${TYPESAFE_API_KEY:-}" ] && [ -x "$HOME/.local/bin/kv" ]; then
  # Stash fallback (idkcraft-vmzq.23): the key travels as env only — this
  # block prints nothing. A still-empty key fails below, before any
  # docker or world work (revmux 01 core-2); the replay keeps its own
  # check for direct invocations.
  TYPESAFE_API_KEY="$("$HOME/.local/bin/kv" get secrets/jev-api-key 2>/dev/null || true)"
  export TYPESAFE_API_KEY
fi
if [ "$RIG_PLANNER" = jev ] && [ -z "${TYPESAFE_API_KEY:-}" ]; then
  echo "RIG_PLANNER=jev needs TYPESAFE_API_KEY (stash secrets/jev-api-key)"; exit 2
fi
if [ "$RIG_PLANNER" = llm ] && [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -x "$HOME/.local/bin/kv" ]; then
  # vhlb.2: same env-only stash fallback as jev, prints nothing.
  ANTHROPIC_API_KEY="$("$HOME/.local/bin/kv" get secrets/minecraft/anthropic-api-key 2>/dev/null || true)"
  export ANTHROPIC_API_KEY
fi
if [ "$RIG_PLANNER" = llm ] && [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  echo "RIG_PLANNER=llm needs ANTHROPIC_API_KEY (stash secrets/minecraft/anthropic-api-key)"; exit 2
fi
if [ -n "${GOAL_WATCHDOG_MS:-}" ]; then export GOAL_WATCHDOG_MS; fi
if [ -n "${GOAL_COMMIT_MS:-}" ]; then export GOAL_COMMIT_MS; fi
if [ -n "${CASTLE_TIDY_MS:-}" ]; then export CASTLE_TIDY_MS; fi
# g0z.62: CASTLE_START_HOUSE=1 (needs CASTLE_START) — a built house at the start spot is the home.
if [ -n "${CASTLE_START_HOUSE:-}" ]; then export CASTLE_START_HOUSE; fi
INIT_MEM="${CASTLE_INIT_MEMORY:-512M}"
MAX_MEM="${CASTLE_MAX_MEMORY:-768M}"
valid_mem() { _m="$1"; case "$_m" in *M|*G) _m="${_m%?}";; *) return 1;; esac; case "$_m" in ''|*[!0-9]*) return 1;; esac; }
valid_mem "$INIT_MEM" || { echo "memory: want <n>M|<n>G, got INIT '$INIT_MEM'"; exit 2; }
valid_mem "$MAX_MEM" || { echo "memory: want <n>M|<n>G, got MAX '$MAX_MEM'"; exit 2; }
mem_mb() { case "$1" in *G) echo $(( ${1%?} * 1024 ));; *) echo "${1%?}";; esac; }
{ [ "$(mem_mb "$INIT_MEM")" -gt 0 ] && [ "$(mem_mb "$INIT_MEM")" -le "$(mem_mb "$MAX_MEM")" ]; } || { echo "memory: INIT $INIT_MEM must be >0 and <= MAX $MAX_MEM"; exit 2; }
VIEW_DIST="${CASTLE_VIEW_DISTANCE:-6}"
SIM_DIST="${CASTLE_SIM_DISTANCE:-4}"
case "$VIEW_DIST" in ''|*[!0-9]*) echo "view-distance: want an integer 2..32, got '$VIEW_DIST'"; exit 2 ;; esac
{ [ "$VIEW_DIST" -ge 2 ] && [ "$VIEW_DIST" -le 32 ]; } || { echo "view-distance: want an integer 2..32, got '$VIEW_DIST'"; exit 2; }
case "$SIM_DIST" in ''|*[!0-9]*) echo "sim-distance: want an integer 2..32, got '$SIM_DIST'"; exit 2 ;; esac
{ [ "$SIM_DIST" -ge 2 ] && [ "$SIM_DIST" -le 32 ]; } || { echo "sim-distance: want an integer 2..32, got '$SIM_DIST'"; exit 2; }
PRODWORLD="${PRODWORLD:-/Users/iv/Projects/.idkcraft-prodworld}"
HERE="$(dirname "$0")"
TREE="$(cd "$HERE/../.." && pwd)"
VARIANT="paper-base"
SRC="$PRODWORLD/replay-data/$VARIANT"
[ -x "$PRODWORLD/START.sh" ] || { echo "no START.sh in $PRODWORLD"; exit 2; }
[ -d "$SRC/world" ] || { echo "no snapshot at $SRC"; exit 2; }
[ -f "$PRODWORLD/world.tar" ] || { echo "no world.tar in $PRODWORLD"; exit 2; }
CONTAINER="idk-castle${RIG_ID:+-$RIG_ID}"
RIG_PORT=25581
RIGDIR="$PRODWORLD/castle-rigs/0"
if [ -n "$RIG_ID" ]; then
  RIG_PORT=$((25581 + $(printf '%d' "'$RIG_ID") - 96))
  RIGDIR="$PRODWORLD/castle-rigs/$RIG_ID"
fi
if [ ! -d "$RIGDIR/replay-data/$VARIANT" ]; then
  echo "seed: $RIGDIR/replay-data/$VARIANT <- $SRC (minus world/, logs/)"
  mkdir -p "$RIGDIR/replay-data"
  rm -rf "$RIGDIR/replay-data/.$VARIANT.tmp"
  rsync -a --exclude /world --exclude /logs "$SRC/" "$RIGDIR/replay-data/.$VARIANT.tmp/"
  mv "$RIGDIR/replay-data/.$VARIANT.tmp" "$RIGDIR/replay-data/$VARIANT"
fi
sed -e "s/--name idk-replay /--name $CONTAINER /" -e "s/-p 25571:/-p $RIG_PORT:/" \
  -e "s/-e EULA=TRUE/-e EULA=TRUE -e INIT_MEMORY=$INIT_MEM -e MAX_MEMORY=$MAX_MEM/" \
  "$PRODWORLD/START.sh" > "$RIGDIR/START.sh"
grep -q -- "--name $CONTAINER " "$RIGDIR/START.sh" && grep -q -- "-p $RIG_PORT:" "$RIGDIR/START.sh" \
  && grep -q -- "MAX_MEMORY=$MAX_MEM" "$RIGDIR/START.sh" \
  || { echo "START.sh no longer has '--name idk-replay ' / '-p 25571:' / '-e EULA=TRUE' — cannot derive rig ${RIG_ID:-0}"; exit 2; }
D="$RIGDIR/replay-data/$VARIANT"
# Per-rig trim (idkcraft-vmzq.24): smaller view/simulation distances cap
# chunk memory so 3-4 rigs fit the host; set every run (idempotent — the
# server rewrites this file on boot, so seed-time only would drift).
for _kv in "view-distance=$VIEW_DIST" "simulation-distance=$SIM_DIST"; do
  _key="${_kv%%=*}"
  if grep -q "^$_key=" "$D/server.properties" 2>/dev/null; then
    sed "s/^$_key=.*/$_kv/" "$D/server.properties" > "$D/server.properties.tmp" \
      && mv "$D/server.properties.tmp" "$D/server.properties"
  else
    echo "$_kv" >> "$D/server.properties"
  fi
done
echo "rig ${RIG_ID:-0}: container $CONTAINER, port $RIG_PORT, data $D"
echo "trim: heap $INIT_MEM/$MAX_MEM, view-distance=$VIEW_DIST, simulation-distance=$SIM_DIST"
if docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "$CONTAINER already running — one run per rig"; exit 2
fi
sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }
SHA_BEFORE="$(sha_of "$PRODWORLD/world.tar")"
GITSHA="$(git -C "$TREE" rev-parse --short HEAD 2>/dev/null || echo '?')"
LOG="/tmp/castle-run-${RIG_ID:-0}.log"
: > "$LOG"
FIFO="/tmp/castle-stdin-$$.fifo"
RCFILE="/tmp/castle-rig-rc-$$"
SRVPID=
kill_tree() { # $1 = pid: its descendants first, then itself (TERM — background jobs ignore INT)
  for _c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$_c"; done
  kill "$1" >/dev/null 2>&1 || true
}
teardown() {
  for _c in $(pgrep -P $$ 2>/dev/null); do kill_tree "$_c"; done
  # v2 body client (g0z.56): only the one this run started.
  if [ "${BODY_STARTED:-}" = 1 ]; then
    BARITONE_CLIENT="$BODY_CLIENT" sh "$TREE/baritone/client.sh" stop >/dev/null 2>&1 || true
  fi
  BODY_STARTED=
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ -n "$SRVPID" ]; then wait "$SRVPID" 2>/dev/null || true; fi
  SRVPID=
  exec 9<&- || true
  rm -f "$FIFO" "$RCFILE" || true
}
on_exit() {
  rc=$?
  teardown
  rig_release
  SHA_AFTER="$(sha_of "$PRODWORLD/world.tar")"
  if [ "$SHA_AFTER" = "$SHA_BEFORE" ]; then
    echo "pristine world.tar untouched ($SHA_AFTER)"
    exit "$rc"
  else
    echo "PRISTINE world.tar CHANGED: $SHA_BEFORE -> $SHA_AFTER"
    exit 2
  fi
}
on_sig() {
  teardown
  echo "interrupted"
  exit 130
}
trap on_exit EXIT
trap on_sig INT TERM
rcon_assert() { # $1 = command; fails the run unless rcon accepts it
  _out=$(docker exec "$CONTAINER" rcon-cli "$1" 2>&1) || { echo "ANTI-NOISE FAILED [$1]: $_out"; exit 2; }
  case "$_out" in
    *Incorrect*|*Unknown*|*incomplete*|*No\ entity*) echo "ANTI-NOISE REJECTED [$1]: $(printf '%s' "$_out" | head -n 1)"; exit 2 ;;
  esac
  echo "anti-noise [$1]: $(printf '%s' "$_out" | head -n 1)"
}
_ptail=$(( $$ % 1000 ))
export CASTLE_TAG="${CASTLE_TAG:-c$_ptail}"
boot() {
  echo "reset: $D/world <- world.tar"
  rm -rf "$D/world"
  tar -xf "$PRODWORLD/world.tar" -C "$D"
  echo "boot: $VARIANT (log $LOG)"
  mkfifo "$FIFO"
  exec 9<> "$FIFO"
  sh "$RIGDIR/START.sh" "$VARIANT" >>"$LOG" 2>&1 <&9 &
  SRVPID=$!
  echo -n "wait: rcon"
  for _ in $(seq 1 36); do
    if docker exec "$CONTAINER" rcon-cli "list" >/dev/null 2>&1; then echo " up"; break; fi
    echo -n "."; sleep 5
  done
  docker exec "$CONTAINER" rcon-cli "list" >/dev/null 2>&1 || { echo " rig never came up (see $LOG)"; exit 2; }
  rcon_assert "difficulty peaceful"
  rcon_assert "gamerule fall_damage false"
  rcon_assert "gamerule advance_weather false"
  rcon_assert "gamerule keep_inventory true"
  rcon_assert "weather clear"
  if [ "$NIGHT" = prod ]; then
    echo "night prod: natural cycle, time 0 at window open, easy + fall damage on all window (no phantoms, no peaceful dawn), world spawn 150 from the pad"
  elif [ "$NIGHT" = 1 ]; then
    echo "night: natural cycle, time 0 at window open, easy + 2 phantoms each nightfall, peaceful each dawn"
  elif [ "${CASTLE_DAYLOCK:-1}" != 0 ]; then
    if _out=$(docker exec "$CONTAINER" rcon-cli "gamerule advance_time false" 2>&1) && \
       case "$_out" in *Incorrect*|*Unknown*|*incomplete*) false ;; *) true ;; esac; then
      echo "anti-noise [gamerule advance_time false]: $(printf '%s' "$_out" | head -n 1)"
    else
      rcon_assert "gamerule do_daylight_cycle false"
    fi
    rcon_assert "time set 1000"
  fi
  if [ "$TICKRATE" != 1 ]; then
    # /tick rate is literal ticks/sec (20 = normal): 2..19 runs SLOWER than
    # wall clock — warn loud, it is almost never what the caller wanted.
    if [ "$TICKRATE" -lt 20 ]; then
      echo "tickrate [$TICKRATE]: BELOW normal 20 tps — the game runs SLOWER than wall clock (60 = 3x, 100 = 5x)"
    fi
    # Accelerator, not regime: a Paper that rejects /tick runs on at wall
    # clock with a loud line (never a silent confound, never a failed run).
    if _out=$(docker exec "$CONTAINER" rcon-cli "tick rate $TICKRATE" 2>&1) && \
       case "$_out" in *Incorrect*|*Unknown*|*incomplete*) false ;; *) true ;; esac; then
      echo "tickrate [$TICKRATE]: $(printf '%s' "$_out" | head -n 1)"
    else
      echo "tickrate [$TICKRATE] REJECTED, running at wall clock: $(printf '%s' "${_out:-?}" | head -n 1)"
      TICKRATE=1
    fi
  fi
  rcon_assert "op CastleGuide$CASTLE_TAG"
  rcon_assert "op CastleBuild$CASTLE_TAG"
}
boot
# v2 body (g0z.56, the stuck-run neuc.5 shape): CASTLE_BODY=baritone runs
# the builder on the Baritone body — the offline client joins under the
# builder name (op'd in boot), the replay drives it over the bridge. Ports
# 7850/7851 + 2 x letter index: clear of the stuck rig's 7778.. and the
# z slot's 7830/7831, so a castle and a stuck v2 run share the box.
case "${CASTLE_BODY:-}" in ''|mineflayer|baritone) ;; *) echo "CASTLE_BODY: want ''|baritone, got '$CASTLE_BODY'"; exit 2 ;; esac
if [ "${CASTLE_BODY:-}" = baritone ]; then
  _bn=0; [ -n "$RIG_ID" ] && _bn=$(( $(printf '%d' "'$RIG_ID") - 96 ))
  BODY_CLIENT="idk-castle-body${RIG_ID:+-$RIG_ID}"
  MOD_PORT=$((7850 + 2 * _bn))
  BODY_CONSOLE_PORT=$((7851 + 2 * _bn))
  BARITONE_MEM="${BARITONE_MEM-2500m}" BARITONE_OFFLINE=1 BARITONE_API=1 RIG_CONTAINER="$CONTAINER" BARITONE_CLIENT="$BODY_CLIENT" \
    BRIDGE_PORT="$BODY_CONSOLE_PORT" MOD_PORT="$MOD_PORT" CLIENT_LOG="/tmp/castle-body-${RIG_ID:-0}.log" \
    sh "$TREE/baritone/client.sh" start "$RIG_PORT" "CastleBuild$CASTLE_TAG" || exit 2
  BODY_STARTED=1
  sleep 6 # Paper's same-IP connection throttle before the guide joins
  export BOT_BODY=baritone BRIDGE_HOST=localhost BRIDGE_PORT="$MOD_PORT" BRIDGE_CONSOLE_PORT="$BODY_CONSOLE_PORT"
fi
export CASTLE_COMPONENT="$COMPONENT" CASTLE_MINS="$MINS" CASTLE_CONTAINER="$CONTAINER" CASTLE_PORT="$RIG_PORT" CASTLE_GITSHA="$GITSHA"
export CASTLE_LITTER="${CASTLE_LITTER:-}" CASTLE_REPAIR="${CASTLE_REPAIR:-}" CASTLE_QUARRY="${CASTLE_QUARRY:-}" CASTLE_CHESTWATER="${CASTLE_CHESTWATER:-}" CASTLE_REKNOCK="${CASTLE_REKNOCK:-}" CASTLE_IDLE="$IDLE" CASTLE_IDLE_DEATH="$IDLE_DEATH" CASTLE_SAND="${CASTLE_SAND:-}" CASTLE_SEED="$SEED" CASTLE_SEED_VERSION="$SEED_VERSION" CASTLE_SEED_DECOR_EXCEPT="${CASTLE_SEED_DECOR_EXCEPT:-}" CASTLE_KIT="$KIT" CASTLE_TICKRATE="$TICKRATE" CASTLE_BLOCKED="$BLOCKED" CASTLE_NIGHT="$NIGHT"
# Absolute: node runs from bot/ after the cd below, so a relative default
# would point at bot/bot/tools/ and every checkpoint would throw.
case "${CASTLE_OUT:-}" in
  /*) ;;
  '') CASTLE_OUT="$TREE/bot/tools/last-castle.json" ;;
  *) CASTLE_OUT="$(cd "$HERE/.." && pwd)/tools/$CASTLE_OUT" ;;
esac
export CASTLE_OUT
export BOT_MEMORY_FILE="${BOT_MEMORY_FILE:-/tmp/castle-mem-${RIG_ID:-0}.json}"
rm -f "$BOT_MEMORY_FILE"
cd "$HERE/.."
# Tee: the verdict must survive on disk even if the caller only keeps a
# tail (or the pipe dies with the run). Node's exit code rides RCFILE.
# Background + wait (idkcraft-ek69): a foreground pipeline would hold a
# trapped INT until node exits; wait returns at once and the trap reaps.
RIGOUT="/tmp/castle-rig-out-${RIG_ID:-0}.log"
: > "$RIGOUT"
{ _rc=0; node tools/castle-replay.js 2>&1 || _rc=$?; echo "$_rc" > "$RCFILE"; } | tee -a "$RIGOUT" &
wait $! || true
_rc="$(cat "$RCFILE" 2>/dev/null || echo 2)"
# 6x7.27: a clean 10-min component leg on origin/master is the shared
# before for every PR on that sha (castle-before.js decides; never fails the run).
if [ "$_rc" = 0 ] && [ -n "$COMPONENT" ] && [ -z "$DIAG" ]; then
  PRODWORLD="$PRODWORLD" node tools/castle-before.js store || true
fi
exit "$_rc"
