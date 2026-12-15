#!/usr/bin/env bash
# Development only: run a LiteLLM gateway on this machine, in Docker, in front of the Anthropic
# API, so an agent started locally has the same kind of gateway it has in a cluster.
# No database, no virtual keys, no budgets: one key, and it listens on localhost only.
# Never use this setup in a cluster.
#
#   export ANTHROPIC_API_KEY=sk-ant-...
#   dev-scripts/litellm.sh          start it in the background and return when it is ready
#   dev-scripts/litellm.sh logs     follow its log (Ctrl+C stops following, not the gateway)
#   dev-scripts/litellm.sh stop     stop and remove it
#
# The models it offers are listed in dev-scripts/litellm-config.yaml. After a change there,
# run the script again: it replaces the running gateway.
set -euo pipefail

PORT=${LITELLM_PORT:-4000}
MASTER_KEY=${LITELLM_MASTER_KEY:-sk-local-dev}
IMAGE=${LITELLM_IMAGE:-ghcr.io/berriai/litellm:main-stable}
NAME=agent-dev-litellm
CONFIG="$(cd "$(dirname "$0")" && pwd)/litellm-config.yaml"
# Seconds to wait for the gateway to answer after the container starts.
READY_TIMEOUT=90

die() {
  echo "error: $*" >&2
  exit 1
}

exists() {
  [ -n "$(docker ps -aq --filter "name=^${NAME}$")" ]
}

command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker is not running"

case "${1:-start}" in
  start) ;;
  logs)
    exists || die "the gateway is not running; start it with: $0"
    exec docker logs -f "$NAME"
    ;;
  stop)
    if exists; then
      docker rm -f "$NAME" >/dev/null
      echo "LiteLLM stopped."
    else
      echo "LiteLLM is not running."
    fi
    exit 0
    ;;
  *) die "unknown command '$1' (use: start, logs, stop)" ;;
esac

[ -n "${ANTHROPIC_API_KEY:-}" ] || die "set ANTHROPIC_API_KEY to an Anthropic API key first"
[ -f "$CONFIG" ] || die "missing $CONFIG"
case "$MASTER_KEY" in
  sk-*) ;;
  *) die "LITELLM_MASTER_KEY must start with sk-" ;;
esac

if exists; then
  echo "Replacing the LiteLLM container that is already there."
  docker rm -f "$NAME" >/dev/null
fi

echo "Starting LiteLLM on http://localhost:$PORT (image: $IMAGE) ..."
# The values of the two keys come from this shell's environment, so they are not on docker's command line.
# No --rm: when the gateway fails to start, its log must still be there to print.
export LITELLM_MASTER_KEY="$MASTER_KEY"
docker run -d --name "$NAME" \
  -p "127.0.0.1:$PORT:4000" \
  -e ANTHROPIC_API_KEY \
  -e LITELLM_MASTER_KEY \
  -v "$CONFIG:/app/config.yaml:ro" \
  "$IMAGE" --config /app/config.yaml --port 4000 >/dev/null

ready=false
for _ in $(seq "$READY_TIMEOUT"); do
  if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != "true" ]; then
    docker logs --tail 30 "$NAME" >&2 || true
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    die "LiteLLM stopped while starting; the end of its log is above"
  fi
  if curl -sf -o /dev/null --max-time 2 "http://localhost:$PORT/health/liveliness"; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  docker logs --tail 30 "$NAME" >&2 || true
  die "LiteLLM did not answer within ${READY_TIMEOUT}s; it is still running, see: $0 logs"
fi

cat <<EOF
LiteLLM is ready and runs in the background.

The agent talks to it with the gateway's own key, $MASTER_KEY, and not with your Anthropic
key: only LiteLLM uses that one. Paste these lines in the terminal where you run the agent
(LLM_MODEL is a model name from dev-scripts/litellm-config.yaml):

  export LLM_BASE_URL=http://localhost:$PORT/v1
  export LLM_API_KEY=$MASTER_KEY
  export LLM_MODEL=claude-opus-5-5
  export LLM_MODEL_OPTIONS='{"compatibility":{"cacheFormat":"anthropic"}}'    # prompt caching

When the agent itself runs in Docker, use http://host.docker.internal:$PORT/v1.

  $0 logs    follow the gateway's log
  $0 stop    stop it
EOF
