#!/usr/bin/env bash
# Development only: everything a local agent run needs, in one script. It installs OpenCode when
# it is missing, starts LiteLLM (dev-scripts/litellm.sh) when it is not running, makes fresh run
# folders with the task in them, and sets the environment variables of the run.
#
#   export ANTHROPIC_API_KEY=sk-ant-...
#   dev-scripts/run-local.sh node src/run.ts
#       set up, then run that command with the variables; your terminal stays as it is
#   source dev-scripts/run-local.sh
#       set up; the variables stay in this terminal (HOME too, so git and ssh stop working in
#       it until teardown), then run the agent yourself: node src/run.ts
#   source dev-scripts/run-local.sh teardown
#       after the sourced form: give this terminal its own HOME back and remove the run's
#       variables. LiteLLM keeps running; stop it with dev-scripts/litellm.sh stop
#
# ANTHROPIC_API_KEY must be set in the environment: LiteLLM calls Anthropic with it. It is not
# an argument, so it is not in the process list. A command this script runs does not get it.
# The command is the agent container (src/run.ts) or the prepare container (src/prepare.ts). The
# folders a pod mounts (/secrets, /config, /context, /input) are folders under GM_DIR here.
# Without prepare there is no GitHub token and no cloned repository. Prepare gets what the run
# starts from, and then needs the GitHub App to mint a token: put its app-id, private-key.pem
# and org files in a folder and set GM_GITHUB_APP_DIR to it. Without them prepare fails at that
# step and, with forge, reports the run as failed.
# With forge: export FORGE_API_URL, TICKET_ID and RUN_ID first (dev-scripts/deploy-forge-api.sh
# and dev-scripts/create-ticket.sh print them). The run then gets its task, system prompt and
# model from forge, and AGENT_TYPE must be the type of that run: plan for a ticket's first run.
# Written to work in bash and, when sourced, in zsh.

# Change the run here, or set the variable before you call the script.
GM_DIR="${GM_DIR:-/tmp/gm}"
GM_TASK="${GM_TASK:-Add Update user endpoint}"
GM_GITHUB_APP_DIR="${GM_GITHUB_APP_DIR:-$GM_DIR/github-app}"
GM_OPENCODE_VERSION=2.4.6
GM_LITELLM_PORT="${LITELLM_PORT:-4000}"

_gm_fail() {
  echo "error: $*" >&2
  return 1
}

_gm_setup() {
  local script_dir="$1"

  [ -n "${ANTHROPIC_API_KEY:-}" ] \
    || { _gm_fail "set ANTHROPIC_API_KEY to your Anthropic API key first: export ANTHROPIC_API_KEY=sk-ant-..."; return 1; }
  # litellm.sh reads it from the environment.
  export ANTHROPIC_API_KEY

  # HOME changes below. Docker and npm must keep using your own, also when this runs twice.
  export GM_REAL_HOME="${GM_REAL_HOME:-$HOME}"

  # 1. OpenCode, the version the image uses.
  if ! command -v opencode >/dev/null 2>&1; then
    echo "Installing OpenCode $GM_OPENCODE_VERSION ..."
    HOME="$GM_REAL_HOME" npm install -g --allow-scripts=@opencode/cli "@opencode/cli@$GM_OPENCODE_VERSION" \
      || { _gm_fail "could not install OpenCode"; return 1; }
  fi

  # 2. LiteLLM, unless it already answers.
  if curl -sf -o /dev/null --max-time 2 "http://localhost:$GM_LITELLM_PORT/health/liveliness"; then
    echo "LiteLLM is already running on http://localhost:$GM_LITELLM_PORT."
  else
    HOME="$GM_REAL_HOME" LITELLM_PORT="$GM_LITELLM_PORT" "$script_dir/litellm.sh" >/dev/null \
      || { _gm_fail "LiteLLM did not start"; return 1; }
    echo "LiteLLM started on http://localhost:$GM_LITELLM_PORT."
  fi

  # 3. Fresh folders for this run, and the task where the agent container reads it.
  rm -rf "$GM_DIR/meta" "$GM_DIR/workspace" "$GM_DIR/home" "$GM_DIR/token"
  mkdir -p "$GM_DIR/meta" "$GM_DIR/workspace" "$GM_DIR/home" || return 1
  printf '%s\n' "$GM_TASK" > "$GM_DIR/meta/task"

  # 4. The run's settings.
  export AGENT_TYPE="${AGENT_TYPE:-plan}"
  export RUN_ID="${RUN_ID:-1234}"
  export TICKET_ID="${TICKET_ID:-789}"
  export META_DIR="$GM_DIR/meta"
  export OUT_DIR="$GM_DIR/out"
  export WORKSPACE="$GM_DIR/workspace"
  export HOME="$GM_DIR/home"
  export OC_SYSTEM_DIR="$GM_DIR/etc-opencode"
  # What a pod mounts. Only the token's folder is made, by prepare; the others are optional,
  # and a file you put in one is used: a skill.<id>.md in config, an .md doc in context.
  export GITHUB_APP_DIR="$GM_GITHUB_APP_DIR"
  export GITHUB_TOKEN_FILE="$GM_DIR/token/token"
  export CONFIG_DIR="$GM_DIR/config"
  export CONTEXT_SRC_DIR="$GM_DIR/context"
  export INPUT_DIR="$GM_DIR/input"
  export TERMINATION_LOG="$GM_DIR/termination-log"
  # On macOS OpenCode does not read OC_SYSTEM_DIR's folder by itself; this points it at the file.
  export OPENCODE_CONFIG="$GM_DIR/etc-opencode/opencode.json"
  export LLM_BASE_URL="http://localhost:$GM_LITELLM_PORT/v1"
  export LLM_API_KEY="${LITELLM_MASTER_KEY:-sk-local-dev}"
  export LLM_MODEL="${LLM_MODEL:-claude-opus-5-5}"
  export LLM_MODEL_OPTIONS='{"compatibility":{"cacheFormat":"anthropic"}}'

  echo "Ready: $AGENT_TYPE run $RUN_ID in $GM_DIR, model $LLM_MODEL. Task: $GM_TASK"
}

# Undoes what a sourced setup left in the terminal: HOME and the run's variables.
_gm_teardown() {
  # The home folder setup remembered. Without one, the account's own home folder.
  local real_home="${GM_REAL_HOME:-}"
  if [ -z "$real_home" ]; then
    real_home="$(eval echo "~$(id -un)")"
  fi
  [ -d "$real_home" ] || { _gm_fail "cannot find your home folder ($real_home)"; return 1; }

  export HOME="$real_home"
  unset GM_REAL_HOME AGENT_TYPE RUN_ID TICKET_ID META_DIR OUT_DIR WORKSPACE \
    OC_SYSTEM_DIR OPENCODE_CONFIG LLM_BASE_URL LLM_API_KEY LLM_MODEL LLM_MODEL_OPTIONS \
    GITHUB_APP_DIR GITHUB_TOKEN_FILE CONFIG_DIR CONTEXT_SRC_DIR INPUT_DIR TERMINATION_LOG
  echo "HOME is $HOME again, and the run's variables are removed from this terminal."
}

# Sourced or run? zsh and bash say it differently.
_gm_sourced=0
if [ -n "${ZSH_VERSION:-}" ]; then
  case "${ZSH_EVAL_CONTEXT:-}" in *:file*) _gm_sourced=1 ;; esac
elif [ "${BASH_SOURCE[0]:-$0}" != "$0" ]; then
  _gm_sourced=1
fi
# The script's own path: BASH_SOURCE in bash, $0 in zsh.
_gm_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

if [ "${1:-}" = teardown ]; then
  if [ "$_gm_sourced" = 1 ]; then
    _gm_teardown
  else
    # A script that is run cannot change the terminal that started it.
    _gm_fail "teardown changes your terminal, so it must be sourced: source dev-scripts/run-local.sh teardown"
  fi
  _gm_status=$?
  unset -f _gm_setup _gm_teardown _gm_fail
  unset _gm_dir GM_DIR GM_TASK GM_GITHUB_APP_DIR GM_OPENCODE_VERSION GM_LITELLM_PORT
  if [ "$_gm_sourced" = 1 ]; then
    unset _gm_sourced
    return "$_gm_status"
  fi
  exit "$_gm_status"
fi

_gm_setup "$_gm_dir"
_gm_status=$?
unset -f _gm_setup _gm_teardown _gm_fail
unset _gm_dir

if [ "$_gm_sourced" = 1 ]; then
  unset _gm_sourced
  if [ "$_gm_status" = 0 ]; then
    echo "The variables are set in this terminal (HOME too). Run the agent: node src/run.ts"
    echo "When you are done: source dev-scripts/run-local.sh teardown"
  fi
  return "$_gm_status"
fi

[ "$_gm_status" = 0 ] || exit "$_gm_status"
if [ "$#" -gt 0 ]; then
  # Only LiteLLM needs the Anthropic key. The agent talks to LiteLLM with LLM_API_KEY.
  unset ANTHROPIC_API_KEY
  exec "$@"
fi
cat <<'EOF2'
The setup is done, but the variables ended with this script. To use them, either

  dev-scripts/run-local.sh node src/run.ts     run a command with them
  source dev-scripts/run-local.sh              keep them in your terminal
EOF2
