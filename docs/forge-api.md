# The forge API

In a software factory, something has to know where each ticket stands and carry one agent's
output to the next. In Grey-Mother that service is **forge**: an agent run calls forge to get
its input and to report its state.

This page is about the part of forge's API an agent run calls. This project holds that
contract and implements the client; forge implements the server. The contract is
[../api/forge-api.openapi.yaml](../api/forge-api.openapi.yaml).
[../examples/forge-api/server.mjs](../examples/forge-api/server.mjs) is a small in-memory
stand-in you can read, and try the agent against without the real service.

Forge is optional for a run. Without it, runs still work: see [Without forge](#without-forge).

## A run is a resource

Forge creates a run before its Job starts: it creates the run, and then asks the controller
for a Job with that run's ID. So forge already knows which ticket and which agent type a run
belongs to, and the pod only reads and reports on the run it was started for:
`/v1/tickets/{ticketId}/runs/{runId}`.

## The four calls

All four are made by the engine, outside OpenCode. They never depend on the model remembering
to make them.

| # | Call | Made by | When |
|---|---|---|---|
| 1 | `GET /v1/tickets/{ticketId}/runs/{runId}/input` | prepare | Before any token is minted. Every agent type makes it |
| 2 | `GET /v1/tickets/{ticketId}` | prepare | Right after call 1, for the ticket's artifacts. Every agent type makes it |
| 3 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with `{"status": "running"}` | agent | After the LLM gateway check passed, before OpenCode starts |
| 4 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with the [output document](output.md) | agent | After the result was checked. Its `status` is `succeeded`, `incomplete` or `failed` |

Every call carries the header `X-Request-Id` with the run's ID, so all the calls of one run can
be followed in forge's logs. Call 2 also carries `X-User-Id: *`: forge wants to know the user
behind a ticket request, and `*` is what it asks an agent to send.

Call 1 returns what the run starts from, and **forge decides what that is**:

- For an agent type that starts from a task (plan): a document with a `task`, for example
  built from the ticket. Whoever starts the Job never writes task text.
- For an agent type that continues earlier work: the output document of the run it continues
  from. In a plan, code, review chain, a code run gets the plan run's document and a review run
  gets the code run's document. Its status must be `succeeded`.
- 404 when the run has no input: forge does not know the run, the run has already ended,
  or there is nothing to continue from. The run then fails before any token is minted or any
  model is called, so a pod that starts late does not repeat finished work.

Call 2 returns the ticket, and the run uses one thing from it: its **artifacts**. An artifact
is a resource a person attached to the ticket, such as a plan, a design, a data set or another
link. Forge keeps its address, not its content, and does not put artifacts in a run's input.

- The engine writes the list (type, name, address) to `_input/artifacts.md` and adds a line
  about it to the agent's prompt. The agent opens the ones the task needs with its own tools,
  for example `curl`, or `gh` for a GitHub link.
- What the agent can open depends on your network policy. With the default one, that is public
  HTTPS; an `http://` or `s3://` address, or one inside your network, cannot be opened. The
  agent is told to continue without what it cannot open and to say so in its final message.
- A ticket without artifacts adds nothing: no file and no line in the prompt.
- An entry with an empty name, or an address that does not start with `https://`, `http://` or
  `s3://`, is left out.

## What forge must expect

- **An end without `running`.** When preparation fails, the agent container never starts. The
  prepare container then reports the output document with status `failed`. The same happens when
  the LLM gateway check fails.
- **No report at all.** A pod that is killed (out of memory, node lost, the Job's deadline)
  reports nothing. Whoever creates the Jobs must watch them for that case.
- **The same report twice.** The client retries up to 3 times on a network error or a 5xx
  answer. Treat the run ID as the idempotency key: answer a repeated status, and any report on a
  run that has already ended, with 200 and change nothing.
- **A 4xx answer is final.** On calls 1 to 3 it stops the run before any model is called. On
  call 4 the run exits with an error; the output document is still in the pod log.

## Configure it

```yaml
# Helm values
forge:
  url: http://forge.grey-mother.svc:3000
networkPolicy:
  forge:                  # where forge runs, so agent pods may reach it
    namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: grey-mother } }
    podSelector: { matchLabels: { app.kubernetes.io/name: forge } }
    port: 3000
```

With forge configured, every run needs a ticket ID and a run ID that forge knows: both are
part of every path. Whoever creates the Job passes them in (`__TICKET_ID__` and `__RUN_ID__` in
the Job template; `--ticket` and `--run-id` in the launcher). They are forge's own IDs, and
both are UUIDs.

The calls carry no credential: forge does not ask for one on these routes. Forge runs in the
same namespace as the agent pods and is not exposed outside the cluster, so what limits who can
make these calls is the network, not a token. See [security.md](security.md) for what that
leaves open.

## Without forge

Leave `forge.url` empty. Then:

- The task comes from the key `task` of the run's input ConfigMap, `<run-id>-input`.
- The previous agent's output comes from `input.json` in the same ConfigMap. The launcher
  puts it there: `--from <run-id>` reads it from that run's pod log, `--input <file>` from a file.
- The output document is printed in the pod log only.
