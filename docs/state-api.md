# The State API

In a software factory, something has to know where each ticket stands and carry one agent's
output to the next. This project calls that service the State API. **In Grey-Mother it is
forge**: an agent run calls forge to get its input and to report its state.

This project defines the contract and implements the client. The contract is
[../api/state-api.openapi.yaml](../api/state-api.openapi.yaml).
[../examples/state-api/server.mjs](../examples/state-api/server.mjs) is a small in-memory server
you can read, and try the agent against without forge.

The State API is optional. Without one, runs still work: see [Without a State API](#without-a-state-api).

## A run is a resource

The server creates a run before its Job starts. In Grey-Mother, forge creates the run and then
asks the controller for a Job with that run's ID. So the server already knows which ticket and
which agent type a run belongs to, and the pod only reads and reports on the run it was started
for: `/v1/tickets/{ticketId}/runs/{runId}`.

## The three calls

All three are made by the engine, outside OpenCode. They never depend on the model remembering
to make them.

| # | Call | Made by | When |
|---|---|---|---|
| 1 | `GET /v1/tickets/{ticketId}/runs/{runId}/input` | prepare | Before any token is minted. Every agent type makes it |
| 2 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with `{"status": "running"}` | agent | After the LLM gateway check passed, before OpenCode starts |
| 3 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with the [output document](output.md) | agent | After the result was checked. Its `status` is `succeeded`, `incomplete` or `failed` |

Call 1 returns what the run starts from, and **the server decides what that is**:

- For an agent type that starts from a task (plan): a document with a `task`, for example
  built from the ticket. Whoever starts the Job never writes task text.
- For an agent type that continues earlier work: the output document of the run it continues
  from. In a plan, code, review chain, a code run gets the plan run's document and a review run
  gets the code run's document. Its status must be `succeeded`.
- 404 when the run has no input: the server does not know the run, the run has already ended,
  or there is nothing to continue from. The run then fails before any token is minted or any
  model is called, so a pod that starts late does not repeat finished work.

If your system uses its own state names, such as `finish-coding`, map them on the server: a run
of the code agent that reports `succeeded` is "finished coding".

## What a server must expect

- **An end without `running`.** When preparation fails, the agent container never starts. The
  prepare container then reports the output document with status `failed`. The same happens when
  the LLM gateway check fails.
- **No report at all.** A pod that is killed (out of memory, node lost, the Job's deadline)
  reports nothing. Whoever creates the Jobs must watch them for that case.
- **The same report twice.** The client retries up to 3 times on a network error or a 5xx
  answer. Treat the run ID as the idempotency key: answer a repeated status, and any report on a
  run that has already ended, with 200 and change nothing.
- **A 4xx answer is final.** On calls 1 and 2 it stops the run before any model is called. On
  call 3 the run exits with an error; the output document is still in the pod log.

## Configure it

```yaml
# Helm values
stateApi:
  url: http://forge.grey-mother.svc:3000
  tokenSecret:            # sent as "Authorization: Bearer <token>". Optional in the contract; forge requires it
    name: state-api-token
    key: token
networkPolicy:
  stateApi:               # where it runs, so agent pods may reach it
    namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: grey-mother } }
    podSelector: { matchLabels: { app.kubernetes.io/name: forge } }
    port: 3000
```

With a State API configured, every run needs a ticket ID and a run ID the server knows: both
are part of every path. Whoever creates the Job passes them in (`__TICKET_ID__` and
`__RUN_ID__` in the Job template; `--ticket` and `--run-id` in the launcher). They are the
server's own IDs. Forge uses UUIDs for both.

The token is present in both containers. The agent container removes it from the environment
of OpenCode and of the commands the model runs, but that is not a hard boundary: treat the token
as something a run could read, and give it no more rights than these three calls need.

## Without a State API

Leave `stateApi.url` empty. Then:

- The task comes from the key `task` of the run's input ConfigMap, `<run-id>-input`.
- The previous agent's output comes from `input.json` in the same ConfigMap. The launcher
  puts it there: `--from <run-id>` reads it from that run's pod log, `--input <file>` from a file.
- The output document is printed in the pod log only.
