#!/usr/bin/env bash
# Start one agent run with nothing but bash and kubectl: read the Job template the Helm chart
# published, fill in its placeholders, create the Job. This is docs/job-template.md as a
# script, for testing a cluster by hand and as a reference for whoever writes a controller.
# The launcher (src/launch.ts) does the same from Node and has a few more input options.
set -euo pipefail

TEMPLATE_CONFIGMAP=agent-job-template

usage() {
  cat <<'EOF'
Start an agent run from the Job template in the cluster, and follow it.

  scripts/create-job.sh plan   --task "Add the ability to create new user types"
  scripts/create-job.sh code   --from <plan-run-id>
  scripts/create-job.sh review --from <code-run-id>
  scripts/create-job.sh <type> --ticket <id> --run-id <id>
                                                    with forge: a run it already knows; the
                                                    task and the input come from it

The first argument is the agent type: plan, code, review, or one you added.

Options:
  --task "text"            what to do (or --task-file <path>). Optional with --from and --input:
                           the run then continues the previous agent's task.
  --from <run-id>          give this run the output of an earlier run, read from its pod log
  --input <file>           the same, from a saved output document
  --ticket <id>            the ticket this run belongs to
  --org <login>            the GitHub organization the run works in. Needed where the chart has
                           several (github.organizations), refused elsewhere
  --model <name>           a model name your LLM gateway offers (default: the chart's llm.defaultModel)
  --run-id <id>            default: <type>-<UTC date>-<UTC time>-<4 hex>. With forge, the
                           ID of the run it created
  -n, --namespace <ns>     default: $AGENT_NAMESPACE, else grey-mother
  --context <name>         the kubectl context to use (default: the current context)
  --template-file <path>   read the Job template from a file and not from the cluster
  --no-follow              create the Job and exit
  --dry-run                print the Job and exit; nothing is created
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

AGENT_TYPE='' TASK='' TASK_FILE='' FROM='' INPUT='' TICKET='' ORG='' MODEL='' RUN_ID=''
NAMESPACE=${AGENT_NAMESPACE:-grey-mother}
CONTEXT='' TEMPLATE_FILE='' FOLLOW=1 DRY_RUN=0

while [ $# -gt 0 ]; do
  case $1 in
    -h | --help) usage; exit 0 ;;
    --no-follow) FOLLOW=0; shift; continue ;;
    --dry-run) DRY_RUN=1; shift; continue ;;
    -*) [ $# -ge 2 ] || die "$1 needs a value" ;;
    *)
      [ -z "$AGENT_TYPE" ] || die "unexpected argument '$1' (see --help)"
      AGENT_TYPE=$1; shift; continue ;;
  esac
  case $1 in
    --task) TASK=$2 ;;
    --task-file) TASK_FILE=$2 ;;
    --from) FROM=$2 ;;
    --input) INPUT=$2 ;;
    --ticket) TICKET=$2 ;;
    --org) ORG=$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]') ;;
    --model) MODEL=$2 ;;
    --run-id) RUN_ID=$2 ;;
    -n | --namespace) NAMESPACE=$2 ;;
    --context) CONTEXT=$2 ;;
    --template-file) TEMPLATE_FILE=$2 ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
  shift 2
done

if [ -z "$AGENT_TYPE" ]; then
  usage >&2
  exit 1
fi
[ -z "$FROM" ] || [ -z "$INPUT" ] || die 'use only one of --from and --input'
[ -z "$TASK" ] || [ -z "$TASK_FILE" ] || die 'use only one of --task and --task-file'
[ -z "$TASK_FILE" ] || [ -r "$TASK_FILE" ] || die "cannot read $TASK_FILE"
[ -z "$INPUT" ] || [ -r "$INPUT" ] || die "cannot read $INPUT"

kube() {
  kubectl ${CONTEXT:+--context "$CONTEXT"} -n "$NAMESPACE" "$@"
}

# The values are pasted into YAML as text, so each one is checked first: nothing that could
# change the structure of the Job may get through. The patterns are those of docs/job-template.md.
check() { # <what> <value> <pattern>
  [[ $2 =~ $3 ]] || die "invalid $1 '$2'"
}

[ -n "$RUN_ID" ] || RUN_ID="$AGENT_TYPE-$(date -u +%Y%m%d-%H%M%S)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
check 'agent type' "$AGENT_TYPE" '^[a-z][a-z0-9-]*$'
check 'run id' "$RUN_ID" '^[a-z0-9][a-z0-9-]{0,62}$'
[ -z "$TICKET" ] || check 'ticket id' "$TICKET" '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'
[ -z "$ORG" ] || check 'organization' "$ORG" '^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$'

# 1. Read the Job template.
if [ -n "$TEMPLATE_FILE" ]; then
  template=$(cat "$TEMPLATE_FILE") || die "cannot read $TEMPLATE_FILE"
else
  template=$(kube get configmap "$TEMPLATE_CONFIGMAP" -o 'jsonpath={.data.job\.yaml}') ||
    die "could not read the Job template (ConfigMap $TEMPLATE_CONFIGMAP in namespace $NAMESPACE). Is the Helm chart installed there?"
  [ -n "$MODEL" ] || MODEL=$(kube get configmap "$TEMPLATE_CONFIGMAP" -o 'jsonpath={.data.default-model}')
fi
[ -n "$template" ] || die 'the Job template is empty'
[ -n "$MODEL" ] || die 'no model: pass --model, or set llm.defaultModel in the Helm chart'
check 'model name' "$MODEL" '^[A-Za-z0-9][A-Za-z0-9._:/@-]*$'

# 2. Replace the placeholders. __GITHUB_ORG__ is only in the template of a chart with several
# organizations: such a template needs --org, and any other refuses it.
# Only forge gives out the codes of a run, so a run started by hand has none.
case $template in
  *__GITHUB_ORG__*) [ -n "$ORG" ] || die 'the Job template is for several GitHub organizations: name the one this run works in (--org <login>)' ;;
  *) [ -z "$ORG" ] || die 'the Job template is for one GitHub organization, so --org would have no effect: leave it out, or set github.organizations in the Helm chart' ;;
esac
job=$(printf '%s\n' "$template" | sed \
  -e "s|__RUN_ID__|$RUN_ID|g" \
  -e "s|__AGENT_TYPE__|$AGENT_TYPE|g" \
  -e "s|__MODEL__|$MODEL|g" \
  -e "s|__TICKET_ID__|$TICKET|g" \
  -e "s|__GITHUB_ORG__|$ORG|g" \
  -e "s|__RUN_CODE__||g" \
  -e "s|__MCP_CODE__||g")
left=$(printf '%s\n' "$job" | grep -oE '__[A-Z][A-Z0-9_]*__' | head -n 1 || true)
[ -z "$left" ] || die "the Job template has a placeholder this script does not know: $left"

if [ "$DRY_RUN" = 1 ]; then
  printf '%s\n' "$job"
  exit 0
fi

# The run's input: its task, and without forge the previous agent's output document.
# Both go in the ConfigMap <run-id>-input, which the Job mounts.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if [ -n "$FROM" ]; then
  check 'run id' "$FROM" '^[a-z0-9][a-z0-9-]{0,62}$'
  # The agent container prints the document; when preparation fails, the prepare container does.
  # Take the last complete block: the engine prints the document after the model has stopped, and
  # text the model wrote earlier can contain the marker lines too.
  for container in agent prepare; do
    kube logs "job/$FROM" -c "$container" 2>/dev/null |
      awk '/^===== AGENT OUTPUT BEGIN/ { on = 1; block = ""; next }
           /^===== AGENT OUTPUT END/ { if (on) last = block; on = 0; next }
           on { block = block $0 "\n" }
           END { printf "%s", last }' >"$tmp/input.json" || true
    [ ! -s "$tmp/input.json" ] || break
  done
  [ -s "$tmp/input.json" ] || die "no output found for run $FROM (still running, failed early, or its pod is gone)"
  INPUT=$tmp/input.json
fi

input_args=()
if [ -n "$TASK_FILE" ]; then input_args+=("--from-file=task=$TASK_FILE"); fi
if [ -n "$TASK" ]; then input_args+=("--from-literal=task=$TASK"); fi
if [ -n "$INPUT" ]; then input_args+=("--from-file=input.json=$INPUT"); fi
[ ${#input_args[@]} -gt 0 ] || [ -n "$TICKET" ] || die 'nothing to do: give --task, --from, --input or --ticket'

echo "context:   ${CONTEXT:-$(kubectl config current-context)}"
echo "namespace: $NAMESPACE"
echo "run:       $RUN_ID   (agent type: $AGENT_TYPE)"
echo "model:     $MODEL"
[ -z "$TICKET" ] || echo "ticket:    $TICKET"
[ -z "$FROM" ] || echo "input:     the output of run $FROM"

# 3. Create the input ConfigMap and the Job. The Job owns the ConfigMap, so both are deleted together.
input_name="$RUN_ID-input"
if [ ${#input_args[@]} -gt 0 ]; then
  kube create configmap "$input_name" "${input_args[@]}" >/dev/null
  kube label configmap "$input_name" "run-id=$RUN_ID" >/dev/null
fi
if ! printf '%s\n' "$job" | kube create -f -; then
  [ ${#input_args[@]} -eq 0 ] || kube delete configmap "$input_name" >/dev/null || true
  die 'the Job was not created'
fi
if [ ${#input_args[@]} -gt 0 ]; then
  uid=$(kube get job "$RUN_ID" -o 'jsonpath={.metadata.uid}')
  kube patch configmap "$input_name" --type merge -p \
    "{\"metadata\":{\"ownerReferences\":[{\"apiVersion\":\"batch/v1\",\"kind\":\"Job\",\"name\":\"$RUN_ID\",\"uid\":\"$uid\"}]}}" >/dev/null
fi

logs_hint="kubectl${CONTEXT:+ --context $CONTEXT} -n $NAMESPACE logs -f job/$RUN_ID --all-containers --prefix"
if [ "$FOLLOW" = 0 ]; then
  echo "follow:    $logs_hint"
  exit 0
fi

# 4. Follow the run: the log of the prepare container, then of the agent container.
pod=''
for _ in $(seq 1 120); do
  pod=$(kube get pods -l "job-name=$RUN_ID" -o 'jsonpath={.items[*].metadata.name}' | awk '{ print $1 }') || true
  [ -z "$pod" ] || break
  sleep 1
done
[ -n "$pod" ] || die "the pod did not appear; check: kubectl -n $NAMESPACE describe job $RUN_ID"

follow_container() { # <initContainerStatuses|containerStatuses> <container>
  local state="{.status.$1[?(@.name==\"$2\")].state" status phase started reason
  while :; do
    status=$(kube get pod "$pod" -o "jsonpath={.status.phase}|$state.running.startedAt}$state.terminated.exitCode}|$state.waiting.reason}") ||
      die "could not read pod $pod"
    IFS='|' read -r phase started reason <<<"$status"
    [ -z "$started" ] || break
    case $reason in
      ErrImagePull | ImagePullBackOff | InvalidImageName | CreateContainerConfigError)
        die "$2: $reason. See: kubectl -n $NAMESPACE describe pod $pod" ;;
    esac
    # prepare failed; the agent container will never start.
    [ "$phase" != Failed ] || return 0
    sleep 2
  done
  echo "──────── $2"
  kube logs -f "$pod" -c "$2" || true
}
follow_container initContainerStatuses prepare
follow_container containerStatuses agent

phase=''
for _ in $(seq 1 15); do
  phase=$(kube get pod "$pod" -o 'jsonpath={.status.phase}')
  if [ "$phase" = Succeeded ] || [ "$phase" = Failed ]; then break; fi
  sleep 2
done
echo '────────'
kube get pod "$pod" -o 'jsonpath={range .status.initContainerStatuses[*]}{.name}: exit {.state.terminated.exitCode} {.state.terminated.message}{"\n"}{end}{range .status.containerStatuses[*]}{.name}: exit {.state.terminated.exitCode} {.state.terminated.message}{"\n"}{end}' |
  grep -v ': exit *$' || true

[ "$phase" = Succeeded ] || die "run $RUN_ID FAILED (pod phase: ${phase:-unknown})"
case $AGENT_TYPE in
  plan) echo "next:      scripts/create-job.sh code --from $RUN_ID" ;;
  code) echo "next:      scripts/create-job.sh review --from $RUN_ID" ;;
esac
