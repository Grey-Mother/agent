# The Job template

The Job template is the single description of an agent pod: the two containers, their volumes,
their limits and their security settings. It belongs to this project. Whoever starts runs
should not carry a copy of its own.

So the Helm chart publishes the template as a ConfigMap, and starting a run is three steps:

1. Read the key `job.yaml` of the ConfigMap `agent-job-template`, in the namespace the chart
   is installed in.
2. Replace its placeholders: five, or six when the chart has several GitHub organizations.
3. Create the Job in that namespace.

The launcher in this repository (`src/launch.ts`) does exactly this. In a software factory a
controller does it for every request it takes from its queue.

[scripts/create-job.sh](../scripts/create-job.sh) is the same three steps with only bash and
`kubectl`. Read it to see every Kubernetes call a controller has to make, or use it to test a
cluster by hand:

```bash
scripts/create-job.sh plan --task "Add GET /orders/:id/status." --context my-test-cluster
scripts/create-job.sh code --from <plan-run-id> --context my-test-cluster
scripts/create-job.sh plan --task "..." --dry-run      # print the Job; create nothing
scripts/create-job.sh plan --task "..." --org acme     # a chart with several organizations
```

## The placeholders

| Placeholder | Value | Allowed |
|---|---|---|
| `__RUN_ID__` | A unique ID for the run. It becomes the Job's name. A run without a ticket pushes to the branch `agent/<run-id>`. With forge it is the ID forge gave the run | `^[a-z0-9][a-z0-9-]{0,62}$`; a lowercase UUID fits. The launcher uses `<type>-<UTC date>-<UTC time>-<4 hex>`, for example `code-20261205-101500-a3f2` |
| `__AGENT_TYPE__` | `plan`, `code`, `review`, or a type you added | `^[a-z][a-z0-9-]*$` |
| `__MODEL__` | A model name the LLM gateway offers. The ConfigMap's key `default-model` holds the chart's `llm.defaultModel`, which is `claude-opus-5-6` unless you changed it | `^[A-Za-z0-9][A-Za-z0-9._:/@-]*$` |
| `__TICKET_ID__` | The ticket the run belongs to, as forge knows it: the ticket's UUID. The ticket's builds push to the branch `agent/<ticket-id>`. Empty for a run without one | `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`, or empty |
| `__RUN_CODE__` | The `run_code` of forge's request for the run, which the pod swaps for the token of an AI plan ([forge-api.md](forge-api.md#on-a-persons-ai-plan)). Empty for a run on the LLM gateway, and so for every run started by hand | `^([0-9a-f]{64})?$` |
| `__MCP_CODE__` | The `mcp_code` of forge's request for the run, which the pod swaps for the MCP servers saved in forge and their tokens ([forge-api.md](forge-api.md#mcp-servers-from-forge)). Empty when the request has none, and so for every run started by hand | `^([0-9a-f]{64})?$` |
| `__GITHUB_ORG__` | Only in the template of a chart with several GitHub organizations (`github.organizations`): the login, in lower case, of the organization the run's ticket belongs to. With forge it is the `organization` of the run request | `^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$`. Never empty: a template that has the placeholder cannot start a run without an organization |

The values are pasted into YAML as text. **Check them against these patterns before you
replace**, so that no value can change the structure of the Job. Never print a run code or an MCP code, also not
in the error for a malformed one: until its run reports `running`, it opens tokens. The
template has each once, in the environment of the `agent` container. `renderJob` in
`src/engine/job-template.ts` is a reference implementation.

`__GITHUB_ORG__` is how a run gets what belongs to its own organization and nothing of
another's. The template writes it only after a name the chart fixes. In the agent type's
ConfigMap a dot separates it from the type: both may have dashes and neither a dot, so no two
pairs of type and organization share a name.

| In the Job | Named | Holds |
|---|---|---|
| The GitHub App Secret, in prepare only | `github-app-__GITHUB_ORG__` | The organization's own GitHub App |
| The agent type's ConfigMap | `agent-__AGENT_TYPE__.__GITHUB_ORG__` | The system prompt, skills and MCP servers for this agent type in this organization |
| The docs ConfigMap | `org-context-__GITHUB_ORG__` | The organization's docs |
| `envFrom` of the agent container | `agent-env-__GITHUB_ORG__` | The tokens of the organization's own MCP servers |

So no value of the placeholder can make a run mount another Secret of the namespace, and a
login such as `123` or `true` stays text: the template quotes the placeholder where it stands
alone, as a label. A controller must know the placeholder before the chart is installed with
several organizations: one that does not stops on it, as on any placeholder it does not know.
With one organization the template has no such placeholder and is the same as before; the
launcher and `scripts/create-job.sh` then refuse `--org`, which could not take effect.

Everything else in the template (the image tag, the gateway address, limits, the address of
forge) was filled in by Helm when the chart was installed. A new limit, mount or environment
variable reaches the cluster with a chart upgrade. Whoever starts runs is not redeployed,
except for a new placeholder: a controller that does not know `__RUN_CODE__` or `__MCP_CODE__` refuses
the template, and then no run starts, so **upgrade the controller before this chart**.

## The run's input

**With forge, the run needs nothing else.** Every agent type gets its instructions from forge,
by ticket and run ID: the task, the system prompt, the model, and the ticket's repositories,
pull requests and artifacts. A controller only creates the Job; it never writes task text. The
model it fills in (`__MODEL__`) is the one a run uses when forge's instructions name none. See
[forge-api.md](forge-api.md).

**Without forge**, which is how runs are started by hand, the input travels in a ConfigMap
named `<run-id>-input`. An agent type that starts from a task (plan) reads the key `task`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: plan-20261205-101500-a3f2-input
data:
  task: |
    Add the ability to create new user types. Audit everything they do.
```

For a run that continues earlier work, put the previous run's output document in the same
ConfigMap under the key `input.json`. It stands in for the ticket: a plan run's repositories and
plan for a code run, a code run's pull requests for a review run.

Create the ConfigMap before the Job: its volume is optional, so a pod that starts first would
run without it. Then make the Job the ConfigMap's owner, so both are deleted together. The
owner reference needs the Job's uid, so that is a patch of the ConfigMap after the Job exists.
A task in this ConfigMap also wins over forge's, which is how a run is given other
instructions by hand.

## What a controller needs

- RBAC in the agents' namespace, with forge:
  - `get` on the ConfigMap `agent-job-template`
  - `create` on Jobs, and `get`, `list` and `watch` on Jobs if it tracks them
- More RBAC only for whoever writes the input ConfigMap (runs without forge). These are
  all the calls `scripts/create-job.sh` and the launcher make:
  - `create` on ConfigMaps, and `patch` on them to make the Job their owner. Without `patch`
    that step is refused with a 403
  - `get` on Jobs, to read the uid for the owner reference
  - `delete` on ConfigMaps, to remove the input when the Job could not be created
  - `get` and `list` on Pods and `get` on `pods/log`, to follow a run and to read an earlier
    run's output document from its log
- To watch its Jobs. A pod that is killed cannot report anything, so a Job that fails without
  a final report is the controller's to notice. Jobs carry the labels `agent-type` and
  `run-id` and the annotation `ticket-id`, and with several organizations the label
  `github-org`.
- To leave a pod its time to end. The template sets `terminationGracePeriodSeconds: 120`, in which
  the agent stops OpenCode, saves a build's work and reports. Deleting a Job must not shorten it,
  so send no `gracePeriodSeconds`, and start the ticket's next run only when the old Job is gone.
- Not to retry blindly. The template sets `backoffLimit: 0`: a run that failed may have
  already pushed commits or opened pull requests.

Agent pods get no Kubernetes access of their own.
