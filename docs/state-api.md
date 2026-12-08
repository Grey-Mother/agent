# The State API

In a software factory, something has to know where each ticket stands and carry one agent's
output to the next. This project calls that service the State API. It defines the contract and
implements the client. **You implement the server.**

The contract is [../api/state-api.openapi.yaml](../api/state-api.openapi.yaml).
[../examples/state-api/server.mjs](../examples/state-api/server.mjs) is a 60-line in-memory
server you can read and try it with.

The State API is optional. Without one, runs still work: see [Without a State API](#without-a-state-api).

## The three calls

All three are made by the engine, outside OpenCode. They never depend on the model remembering
to make them.

| # | Call | Made by | When |
|---|---|---|---|
| 1 | `GET /v1/tickets/{ticketId}/input?agent_type=…&run_id=…` | prepare | Before any token is minted. Skipped by agent types that start from a task (plan) |
| 2 | `POST /v1/tickets/{ticketId}/runs/{runId}/started` | agent | After the LLM gateway check passed, before OpenCode starts |
| 3 | `POST /v1/tickets/{ticketId}/runs/{runId}/finished` | agent | After the result was checked. The body is the [output document](output.md) |

Call 1 returns the output document of the run this agent continues from. **Your server decides
which run that is.** In a plan, code, review chain: a code run gets the plan run's document,
a review run gets the code run's document. Return 404 when there is none; the run then fails.

The reports carry the agent type and a status (`succeeded`, `incomplete`, `failed`). If your
system uses its own state names, such as `finish-coding`, map them on the server:
`agent_type: code` + `finished` + `succeeded` is "finished coding".

## What your server must expect

- **`finished` without `started`.** When preparation fails, the agent container never starts.
  The prepare container then reports the run as finished with status `failed`. The same happens
  when the LLM gateway check fails.
- **No report at all.** A pod that is killed (out of memory, node lost, the Job's deadline)
  reports nothing. Whoever creates the Jobs must watch them for that case.
- **The same report twice.** The client retries up to 3 times on a network error or a 5xx
  answer. Treat the run ID as the idempotency key.
- **A 4xx answer is final.** On `started` it stops the run before any model is called. On
  `finished` the run exits with an error; the output document is still in the pod log.

## Configure it

```yaml
# Helm values
stateApi:
  url: http://state-api.factory.svc:8080
  tokenSecret:            # optional: sent as "Authorization: Bearer <token>"
    name: state-api-token
    key: token
networkPolicy:
  stateApi:               # where it runs, so agent pods may reach it
    namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: factory } }
    podSelector: { matchLabels: { app: state-api } }
    port: 8080
```

With a State API configured, every run needs a ticket ID: it is part of every path. Whoever
creates the Job passes it in (`__TICKET_ID__` in the Job template, `--ticket` in the launcher).

The token is present in both containers. The agent container removes it from the environment
of OpenCode and of the commands the model runs, but that is not a hard boundary: treat the token
as something a run could read, and give it no more rights than these three calls need.

## Without a State API

Leave `stateApi.url` empty. Then:

- The previous agent's output comes from `input.json` in the run's input ConfigMap. The launcher
  puts it there: `--from <run-id>` reads it from that run's pod log, `--input <file>` from a file.
- The output document is printed in the pod log only.
