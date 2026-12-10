# The Job template

The Job template is the single description of an agent pod: the two containers, their volumes,
their limits and their security settings. It belongs to this project. Whoever starts runs
should not carry a copy of its own.

So the Helm chart publishes the template as a ConfigMap, and starting a run is three steps:

1. Read the key `job.yaml` of the ConfigMap `agent-job-template`, in the namespace the chart
   is installed in.
2. Replace four placeholders.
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
```

## The placeholders

| Placeholder | Value | Allowed |
|---|---|---|
| `__RUN_ID__` | A unique ID for the run. It becomes the Job's name and the suffix of the branch `agent/<run-id>`. With a State API it is the ID the State API gave the run | `^[a-z0-9][a-z0-9-]{0,62}$`; a lowercase UUID fits. The launcher uses `<type>-<UTC date>-<UTC time>-<4 hex>`, for example `code-20261205-101500-a3f2` |
| `__AGENT_TYPE__` | `plan`, `code`, `review`, or a type you added | `^[a-z][a-z0-9-]*$` |
| `__MODEL__` | A model name the LLM gateway offers. The ConfigMap's key `default-model` holds the chart's `llm.defaultModel` | `^[A-Za-z0-9][A-Za-z0-9._:/@-]*$` |
| `__TICKET_ID__` | The ticket the run belongs to, as the State API knows it (forge: the ticket's UUID). Empty for a run without one | `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`, or empty |

The values are pasted into YAML as text. **Check them against these patterns before you
replace**, so that no value can change the structure of the Job. `renderJob` in
`src/engine/job-template.ts` is a reference implementation.

Everything else in the template (the image tag, the gateway address, limits, the State API
address) was filled in by Helm when the chart was installed. A new limit, mount or environment
variable reaches the cluster with a chart upgrade. Whoever starts runs is not redeployed.

## The run's input

**With a State API, the run needs nothing else.** Every agent type gets its input from the
State API, by ticket and run ID: the task for an agent type that starts from one (plan), the
previous agent's output for the others. A controller only creates the Job; it never writes task
text. See [state-api.md](state-api.md).

**Without a State API**, which is how runs are started by hand, the input travels in a ConfigMap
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

For an agent type that continues earlier work, put the previous run's output document in the
same ConfigMap under the key `input.json`.

Create the ConfigMap before the Job: its volume is optional, so a pod that starts first would
run without it. Then make the Job the ConfigMap's owner, so both are deleted together. The
owner reference needs the Job's uid, so that is a patch of the ConfigMap after the Job exists.
A task in this ConfigMap also wins over the State API's, which is how a run is given other
instructions by hand.

## What a controller needs

- RBAC in the agents' namespace, with a State API:
  - `get` on the ConfigMap `agent-job-template`
  - `create` on Jobs, and `get`, `list` and `watch` on Jobs if it tracks them
- More RBAC only for whoever writes the input ConfigMap (runs without a State API). These are
  all the calls `scripts/create-job.sh` and the launcher make:
  - `create` on ConfigMaps, and `patch` on them to make the Job their owner. Without `patch`
    that step is refused with a 403
  - `get` on Jobs, to read the uid for the owner reference
  - `delete` on ConfigMaps, to remove the input when the Job could not be created
  - `get` and `list` on Pods and `get` on `pods/log`, to follow a run and to read an earlier
    run's output document from its log
- To watch its Jobs. A pod that is killed cannot report anything, so a Job that fails without
  a final report is the controller's to notice. Jobs carry the labels `agent-type` and
  `run-id` and the annotation `ticket-id`.
- Not to retry blindly. The template sets `backoffLimit: 0`: a run that failed may have
  already pushed commits or opened pull requests.

Agent pods get no Kubernetes access of their own.
