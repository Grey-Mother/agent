#!/usr/bin/env bash
# Development only: submit a ticket to the local forge (dev-scripts/deploy-forge-api.sh) and print
# the two IDs a local agent run needs. Forge starts a ticket's pipeline when it is submitted, so
# its answer already holds the first run: a plan run.
#
#   dev-scripts/create-ticket.sh                         a ticket; its plan run names the repositories
#   dev-scripts/create-ticket.sh my-org/api my-org/web   a ticket that already names repositories;
#                                                        a succeeded plan run replaces them
#   eval "$(dev-scripts/create-ticket.sh)"               the first, and TICKET_ID and RUN_ID are
#                                                        set in this terminal for run-local.sh
#
# The ticket's later runs (build, review) get new run IDs. Forge shows them on the ticket:
#   curl -s "$FORGE_API_URL/v1/tickets/$TICKET_ID" -H 'X-Request-Id: me' -H 'X-User-Id: local-dev'
# A ticket without a risk counts as R3, so it waits at a plan_approval gate after its plan. Set
# GM_RISK=R1 for a ticket that goes from plan straight to build.
#
# Only the two export lines go to standard output; everything else goes to standard error.
# Forge fails a run that is still waiting for its agent 15 minutes after the ticket was submitted.
set -euo pipefail

# Change the ticket here, or set the variable before you call the script.
GM_TASK="${GM_TASK:-Add Update user endpoint}"
GM_DESCRIPTION="${GM_DESCRIPTION:-$GM_TASK}"
GM_DOD="${GM_DOD:-The change is implemented and tested}"
# R0 to R3, or empty for a ticket without a risk.
GM_RISK="${GM_RISK:-}"
FORGE_API_URL="${FORGE_API_URL:-http://localhost:${FORGE_PORT:-3000}}"
FORGE_API_URL="${FORGE_API_URL%/}"

die() {
  echo "error: $*" >&2
  exit 1
}

command -v curl >/dev/null || die "curl is not installed"
command -v node >/dev/null || die "node is not installed"

# node writes and reads the JSON, so any text is safe in a title or a description.
# Repositories are optional: without any, the ticket's plan run names them.
body="$(GM_TASK="$GM_TASK" GM_DESCRIPTION="$GM_DESCRIPTION" GM_DOD="$GM_DOD" GM_RISK="$GM_RISK" node -e '
  const { GM_TASK, GM_DESCRIPTION, GM_DOD, GM_RISK } = process.env;
  const repositories = process.argv.slice(1);
  console.log(JSON.stringify({
    title: GM_TASK,
    description: GM_DESCRIPTION,
    origin: "api",
    ...(repositories.length > 0 && { repositories }),
    ...(GM_RISK && { risk: { level: GM_RISK, reason: "set by create-ticket.sh" } }),
    dod: [GM_DOD],
  }));
' "$@")"

# Forge wants both headers on every ticket request; any text will do.
response="$(curl -sS --max-time 30 -w '\n%{http_code}' "$FORGE_API_URL/v1/tickets/" \
  -H 'Content-Type: application/json' \
  -H "X-Request-Id: create-ticket-$(date +%s)" \
  -H 'X-User-Id: local-dev' \
  -d "$body")" \
  || die "forge does not answer at $FORGE_API_URL; start it with: $(dirname "$0")/deploy-forge-api.sh"
status="${response##*$'\n'}"
answer="${response%$'\n'*}"
[ "$status" = 201 ] || die "forge answered $status: $answer"

# One line: the ticket's id and key, then the id and station of the run forge requested.
ids="$(printf '%s' "$answer" | node -e '
  const ticket = JSON.parse(require("fs").readFileSync(0, "utf8"));
  // A forge up to 1.5.0 sends the runs as `stations`, each naming its station `name`.
  const run = (ticket.runs ?? ticket.stations ?? []).find(({ status }) => status === "requested");
  if (!ticket.id || !run) process.exit(1);
  console.log([ticket.id, ticket.key, run.id, run.station ?? run.name].join(" "));
')" || die "forge's answer has no requested run: $answer"
read -r ticket_id ticket_key run_id station <<<"$ids"

echo "Ticket $ticket_key is submitted, and its $station run waits for an agent." >&2
echo "export TICKET_ID=$ticket_id"
echo "export RUN_ID=$run_id"
