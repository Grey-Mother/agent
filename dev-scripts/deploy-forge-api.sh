#!/usr/bin/env bash
# Development only: run forge (the Grey-Mother API) on this machine, in Docker, with the Postgres
# and the Kafka it needs, so an agent started locally has a real forge to report to.
# Three containers on one Docker network, all listening on localhost only. The database lives
# in its container: stop removes it. Never use this setup in a cluster.
#
#   dev-scripts/deploy-forge-api.sh              start all three and return when forge is ready
#   dev-scripts/deploy-forge-api.sh logs         follow forge's log (Ctrl+C stops following only)
#   dev-scripts/deploy-forge-api.sh logs kafka   the same for kafka or postgres
#   dev-scripts/deploy-forge-api.sh stop         stop and remove all three, and the database
#
# Run it again to change forge's version or settings: it replaces the forge container and keeps
# Postgres and Kafka, so the tickets stay. With FORGE_VERSION=main, running it again also gets
# the newest build of forge's main branch.
#
# GitHub: forge merges pull requests as a GitHub App. To let it, set all three before starting:
#   export GITHUB_APP_ID=... GITHUB_ORG=... GITHUB_APP_PRIVATE_KEY="$(cat key.pem)"
# Without them forge gets a throwaway key and a GitHub address nothing listens on: tickets and
# runs work, and whatever needs GitHub fails without leaving this machine.
set -euo pipefail

# The forge to run: a release, which is a git tag of github.com/Grey-Mother/forge such as v1.3.0,
# or "main" for the newest build of its main branch.
# The default is main because the agent needs the API no release has yet (the run's
# instructions, and artifacts that hold their content): v1.3.0 and older do not have it. Set it
# to the first release that does, once there is one.
FORGE_VERSION=${FORGE_VERSION:-main}
if [ "$FORGE_VERSION" = main ]; then
  FORGE_REF=main
  DEFAULT_IMAGE=ghcr.io/grey-mother/forge/main:main
else
  # A release's image is tagged with the version without its "v".
  FORGE_REF="v${FORGE_VERSION#v}"
  DEFAULT_IMAGE="ghcr.io/grey-mother/forge/tags:${FORGE_VERSION#v}"
fi
# Set FORGE_IMAGE to run another build.
FORGE_IMAGE=${FORGE_IMAGE:-$DEFAULT_IMAGE}
# Forge reads its pipeline from a file the image does not hold. Default: the one of the same
# version, downloaded once (every time for main, which moves). Set FORGE_PIPELINE_FILE to try your own.
FORGE_PIPELINE_FILE=${FORGE_PIPELINE_FILE:-}
FORGE_PORT=${FORGE_PORT:-3000}
POSTGRES_PORT=${POSTGRES_PORT:-5432}
KAFKA_PORT=${KAFKA_PORT:-9092}
# The versions forge's own tests run against.
POSTGRES_IMAGE=${POSTGRES_IMAGE:-postgres:18-alpine}
KAFKA_IMAGE=${KAFKA_IMAGE:-apache/kafka:3.9.1}

NETWORK=agent-dev-forge
FORGE=agent-dev-forge
POSTGRES=agent-dev-postgres
KAFKA=agent-dev-kafka
TOPIC=forge.station.requested
CACHE_DIR=${GM_DIR:-/tmp/gm}/forge
PIPELINE_URL="https://raw.githubusercontent.com/Grey-Mother/forge/$FORGE_REF/chart/forge/pipeline.yaml"
# Inside the Docker network. The password protects nothing: Postgres listens on localhost only.
DATABASE_URL="postgres://postgres:postgres@$POSTGRES:5432/forge"
# Seconds to wait for each container to be ready.
READY_TIMEOUT=90

die() {
  echo "error: $*" >&2
  exit 1
}

# main is a branch, not a release: its image and its pipeline file change, and must change together.
moving() {
  [ "$FORGE_VERSION" = main ]
}

exists() {
  [ -n "$(docker ps -aq --filter "name=^$1$")" ]
}

running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}

# Prints the end of a container's log and stops the script. The container stays, for its log.
die_with_log() {
  local name="$1"
  shift
  docker logs --tail 30 "$name" >&2 || true
  die "$*; the end of its log is above"
}

# wait_for <container> <command...>: runs the command every second until it succeeds.
wait_for() {
  local name="$1"
  shift
  for _ in $(seq "$READY_TIMEOUT"); do
    running "$name" || die_with_log "$name" "$name stopped while starting"
    if "$@" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die_with_log "$name" "$name was not ready within ${READY_TIMEOUT}s"
}

postgres_ready() {
  # Over TCP: while the image sets the database up, Postgres answers on its socket only.
  docker exec "$POSTGRES" pg_isready -h 127.0.0.1 -U postgres -d forge
}

create_topic() {
  # Forge does not create its topic and does not start without it.
  docker exec "$KAFKA" /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:29092 \
    --create --if-not-exists --topic "$TOPIC" --partitions 1 --replication-factor 1
}

forge_ready() {
  curl -sf -o /dev/null --max-time 2 "http://localhost:$FORGE_PORT/health"
}

start_postgres() {
  if running "$POSTGRES"; then
    echo "Postgres is already running: kept, with its data."
    return 0
  fi
  if exists "$POSTGRES"; then
    docker rm -f "$POSTGRES" >/dev/null
  fi
  echo "Starting Postgres on localhost:$POSTGRES_PORT (image: $POSTGRES_IMAGE) ..."
  docker run -d --name "$POSTGRES" --network "$NETWORK" \
    -p "127.0.0.1:$POSTGRES_PORT:5432" \
    -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=forge \
    "$POSTGRES_IMAGE" >/dev/null
}

start_kafka() {
  if running "$KAFKA"; then
    echo "Kafka is already running: kept."
    return 0
  fi
  if exists "$KAFKA"; then
    docker rm -f "$KAFKA" >/dev/null
  fi
  echo "Starting Kafka on localhost:$KAFKA_PORT (image: $KAFKA_IMAGE) ..."
  # One node that is broker and controller. Two listeners, because a broker tells its clients
  # where to reach it: forge, inside the network, by container name; you, on the host, by localhost.
  docker run -d --name "$KAFKA" --hostname "$KAFKA" --network "$NETWORK" \
    -p "127.0.0.1:$KAFKA_PORT:9092" \
    -e KAFKA_NODE_ID=0 \
    -e KAFKA_PROCESS_ROLES=controller,broker \
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=0@localhost:9093 \
    -e KAFKA_LISTENERS=INTERNAL://0.0.0.0:29092,EXTERNAL://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093 \
    -e "KAFKA_ADVERTISED_LISTENERS=INTERNAL://$KAFKA:29092,EXTERNAL://localhost:$KAFKA_PORT" \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
    -e KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL \
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=INTERNAL:PLAINTEXT,EXTERNAL:PLAINTEXT,CONTROLLER:PLAINTEXT \
    -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
    "$KAFKA_IMAGE" >/dev/null
}

# Sets PIPELINE to the file forge gets, or to nothing for a release from before forge had one.
find_pipeline() {
  PIPELINE=""
  if [ -n "$FORGE_PIPELINE_FILE" ]; then
    [ -f "$FORGE_PIPELINE_FILE" ] || die "FORGE_PIPELINE_FILE: no such file: $FORGE_PIPELINE_FILE"
    PIPELINE="$(cd "$(dirname "$FORGE_PIPELINE_FILE")" && pwd)/$(basename "$FORGE_PIPELINE_FILE")"
    return 0
  fi
  local file="$CACHE_DIR/pipeline-${FORGE_VERSION#v}.yaml"
  if moving || [ ! -s "$file" ]; then
    mkdir -p "$CACHE_DIR"
    local status
    status="$(curl -sS -L --max-time 30 -o "$file.part" -w '%{http_code}' "$PIPELINE_URL")" \
      || die "could not download forge's pipeline file from $PIPELINE_URL"
    case "$status" in
      200) mv "$file.part" "$file" ;;
      404)
        rm -f "$file.part"
        echo "Forge $FORGE_VERSION has no pipeline file: starting without one."
        return 0
        ;;
      *)
        rm -f "$file.part"
        die "could not download forge's pipeline file: $PIPELINE_URL answered $status"
        ;;
    esac
  fi
  PIPELINE="$file"
}

# Sets the GitHub App variables forge requires: yours, or fake ones.
github_settings() {
  if [ -n "${GITHUB_APP_ID:-}" ] && [ -n "${GITHUB_ORG:-}" ] && [ -n "${GITHUB_APP_PRIVATE_KEY:-}" ]; then
    export GITHUB_APP_ID GITHUB_ORG GITHUB_APP_PRIVATE_KEY
    GITHUB_NOTE="as the GitHub App $GITHUB_APP_ID on $GITHUB_ORG"
    return 0
  fi
  if [ -n "${GITHUB_APP_ID:-}${GITHUB_ORG:-}${GITHUB_APP_PRIVATE_KEY:-}" ]; then
    die "set all three of GITHUB_APP_ID, GITHUB_ORG and GITHUB_APP_PRIVATE_KEY, or none of them"
  fi
  command -v openssl >/dev/null || die "openssl is not installed; it makes the throwaway GitHub App key"
  export GITHUB_APP_ID=1
  export GITHUB_ORG=forge-local
  GITHUB_APP_PRIVATE_KEY="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | base64 | tr -d '\n')"
  [ -n "$GITHUB_APP_PRIVATE_KEY" ] || die "openssl could not make the throwaway GitHub App key"
  export GITHUB_APP_PRIVATE_KEY
  # CLUSTER=local is what lets forge take a plain http address here. Nothing listens on port 9.
  export CLUSTER=local
  export GITHUB_API_URL=http://127.0.0.1:9
  GITHUB_NOTE="without GitHub: a throwaway key, so merging pull requests fails"
}

start_forge() {
  if exists "$FORGE"; then
    echo "Replacing the forge container that is already there."
    docker rm -f "$FORGE" >/dev/null
  fi

  echo "Applying forge's database migrations ..."
  docker run --rm --network "$NETWORK" -e "DATABASE_URL=$DATABASE_URL" \
    --entrypoint node "$FORGE_IMAGE" dist/integrations/postgres/migrate.js \
    || die "the database migrations failed; their log is above"

  local args=(
    -d --name "$FORGE" --network "$NETWORK"
    -p "127.0.0.1:$FORGE_PORT:3000"
    -e "DATABASE_URL=$DATABASE_URL"
    -e "KAFKA_HOST=$KAFKA:29092"
    -e "KAFKA_STATION_REQUESTED_TOPIC=$TOPIC"
    # Their values come from this shell's environment, so the key is not on docker's command line.
    -e GITHUB_APP_ID -e GITHUB_ORG -e GITHUB_APP_PRIVATE_KEY
  )
  if [ -n "${GITHUB_API_URL:-}" ]; then
    args+=(-e GITHUB_API_URL)
  fi
  if [ -n "${CLUSTER:-}" ]; then
    args+=(-e CLUSTER)
  fi
  if [ -n "${LOG_LEVEL:-}" ]; then
    args+=(-e LOG_LEVEL)
  fi
  if [ -n "$PIPELINE" ]; then
    args+=(-e PIPELINE_CONFIG_PATH=/etc/forge/pipeline.yaml -v "$PIPELINE:/etc/forge/pipeline.yaml:ro")
  fi

  echo "Starting forge $FORGE_VERSION on http://localhost:$FORGE_PORT (image: $FORGE_IMAGE) ..."
  # No --rm: when forge fails to start, its log must still be there to print.
  docker run "${args[@]}" "$FORGE_IMAGE" >/dev/null
}

command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker is not running"

case "${1:-start}" in
  start) ;;
  logs)
    case "${2:-forge}" in
      forge) name=$FORGE ;;
      postgres) name=$POSTGRES ;;
      kafka) name=$KAFKA ;;
      *) die "unknown container '$2' (use: forge, postgres, kafka)" ;;
    esac
    exists "$name" || die "${2:-forge} is not running; start it with: $0"
    exec docker logs -f "$name"
    ;;
  stop)
    for name in "$FORGE" "$KAFKA" "$POSTGRES"; do
      if exists "$name"; then
        docker rm -f -v "$name" >/dev/null
        echo "Removed $name."
      fi
    done
    if docker network inspect "$NETWORK" >/dev/null 2>&1; then
      docker network rm "$NETWORK" >/dev/null
    fi
    echo "Forge, Kafka and Postgres are stopped, and the database is gone."
    exit 0
    ;;
  *) die "unknown command '$1' (use: start, logs, stop)" ;;
esac

github_settings

# A wrong version fails here, with docker's own message, before anything is started.
if moving || ! docker image inspect "$FORGE_IMAGE" >/dev/null 2>&1; then
  echo "Pulling $FORGE_IMAGE ..."
  docker pull "$FORGE_IMAGE" || die "could not pull $FORGE_IMAGE; is FORGE_VERSION ($FORGE_VERSION) a forge release, or main?"
fi
find_pipeline

docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null

start_postgres
start_kafka
wait_for "$POSTGRES" postgres_ready
wait_for "$KAFKA" create_topic
start_forge
wait_for "$FORGE" forge_ready

cat <<EOF
Forge $FORGE_VERSION is ready and runs in the background, $GITHUB_NOTE.

  forge      http://localhost:$FORGE_PORT
  Postgres   postgres://postgres:postgres@localhost:$POSTGRES_PORT/forge
  Kafka      localhost:$KAFKA_PORT, topic $TOPIC

Submit a ticket. Forge creates its first run, a plan run, and sends it to Kafka. This prints
the ticket's and the run's IDs as TICKET_ID and RUN_ID, and eval sets them in your terminal:

  eval "\$($(dirname "$0")/create-ticket.sh)"

A local agent run also needs forge's address:

  export FORGE_API_URL=http://localhost:$FORGE_PORT

When the agent itself runs in Docker, use http://host.docker.internal:$FORGE_PORT.

  $0 logs    follow forge's log
  $0 stop    stop everything and remove the database
EOF
