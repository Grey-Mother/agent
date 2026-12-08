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
| `__RUN_ID__` | A unique ID for the run. It becomes the Job's name and the suffix of the branch `agent/<run-id>` | `^[a-z0-9][a-z0-9-]{0,62}$`. The launcher uses `<type>-<UTC date>-<UTC time>-<4 hex>`, for example `code-20261205-101500-a3f2` |
| `__AGENT_TYPE__` | `plan`, `code`, `review`, or a type you added | `^[a-z][a-z0-9-]*$` |
| `__MODEL__` | A model name the LLM gateway offers. The ConfigMap's key `default-model` holds the chart's `llm.defaultModel` | `^[A-Za-z0-9][A-Za-z0-9._:/@-]*$` |
| `__TICKET_ID__` | The ticket the run belongs to. Empty for a run without one | `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`, or empty |

The values are pasted into YAML as text. **Check them against these patterns before you
replace**, so that no value can change the structure of the Job. `renderJob` in
`src/engine/job-template.ts` is a reference implementation.

Everything else in the template (the image tag, the gateway address, limits, the State API
address) was filled in by Helm when the chart was installed. A new limit, mount or environment
variable reaches the cluster with a chart upgrade. Whoever starts runs is not redeployed.

## The run's input

An agent type that starts from a task (plan) reads it from a ConfigMap named `<run-id>-input`,
key `task`. Create it before the Job. Make the Job its owner, so it is deleted with the Job:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: plan-20261205-101500-a3f2-input
data:
  task: |
    Add the ability to create new user types. Audit everything they do.
```

Agent types that continue earlier work get their input from the State API, by ticket ID, and
need no ConfigMap. Without a State API, put the previous run's output document in the same
ConfigMap under the key `input.json`.

## What a controller needs

- RBAC in the agents' namespace: `get` on the ConfigMap `agent-job-template`, `create` on
  ConfigMaps and on Jobs, and `get`/`watch` on Jobs if it tracks them.
- To watch its Jobs. A pod that is killed cannot report anything, so a Job that fails without
  a `finished` report is the controller's to notice. Jobs carry the labels `agent-type` and
  `run-id` and the annotation `ticket-id`.
- Not to retry blindly. The template sets `backoffLimit: 0`: a run that failed may have
  already pushed commits or opened pull requests.

Agent pods get no Kubernetes access of their own.
