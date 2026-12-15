# The forge API

In a software factory, something has to know where each ticket stands and carry one agent's
output to the next. In Grey-Mother that service is **forge**: an agent run calls forge to get
its prompt and to report its state.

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
| 1 | `GET /v1/tickets/{ticketId}/runs/{runId}/prompt` | prepare | Before any token is minted. Every agent type makes it |
| 2 | `GET /v1/tickets/{ticketId}` | prepare | Right after call 1, for the ticket's artifacts. Every agent type makes it |
| 3 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with `{"status": "running"}` | agent | After the LLM gateway check passed, before OpenCode starts |
| 4 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with the [output document](output.md) | agent | After the result was checked. Its `status` is `succeeded`, `incomplete` or `failed` |

Every call carries the header `X-Request-Id` with the run's ID. Forge requires it on all of
these routes, and it lets all the calls of one run be followed in forge's logs. Call 2 also
carries `X-User-Id: *`: forge wants to know the user behind a ticket request, and `*` is what it
asks an agent to send.

Call 1 returns what the run starts from, and **forge decides what that is**:

- For an agent type that starts from a task (plan): a document with a `task`, for example
  built from the ticket. Whoever starts the Job never writes task text.
- For an agent type that continues earlier work: the output document of the run it continues
  from. In a plan, code, review chain, a code run gets the plan run's document and a review run
  gets the code run's document. Its status must be `succeeded`.
- 404 when the run has no prompt: forge does not know the run, the run has already ended,
  or there is nothing to continue from. The run then fails before any token is minted or any
  model is called, so a pod that starts late does not repeat finished work.

Call 2 returns the ticket, and the run uses one thing from it: its **artifacts**. An artifact
is a resource attached to the ticket, such as a plan, a design, a data set or another link. A
person attaches one, and so does a run that reports one (see call 4 below). Forge keeps its
address, not its content, and does not put artifacts in its /prompt answer.

- The engine writes the list (type, name, address) to `_input/artifacts.md` and adds a line
  about it to the agent's prompt. The agent opens the ones the task needs with its own tools,
  for example `curl`, or `gh` for a GitHub link.
- What the agent can open depends on your network policy. With the default one, that is public
  HTTPS; an `http://` or `s3://` address, or one inside your network, cannot be opened. The
  agent is told to continue without what it cannot open and to say so in its final message.
- A ticket without artifacts adds nothing: no file and no line in the prompt.
- An entry with an empty name, or an address that does not start with `https://`, `http://` or
  `s3://`, is left out.

## The report that ends a run

Call 4 sends the whole [output document](output.md). Forge stores it as it is and reads three
things from it: `status`, `error` and `result`. Forge refuses a null or empty `error`, so a run
without a reason sends no `error` at all; forge's answer likewise leaves out a field with no value.

**Four fields of `result` have a shape forge fixes.** When the result has them, forge checks
them, and an item with a missing, wrong or extra field makes it refuse the whole report (400):

| Field | An item has exactly | Sent by |
|---|---|---|
| `result.pull_requests` | `repo`, `number`, `url` (`https://`) | code |
| `result.reviews` | `repo`, `number`, `verdict` | review |
| `result.artifacts` | `type` (`plan`, `design`, `data`, `link`), `name`, `url` | none of the built-in types; an agent type you add |
| `result.risk` | `level` (`R0` to `R3`), `reason`. One object, not a list | none of the built-in types |

Everything else in the result belongs to the agent type.

**Artifacts.** A run can hand over resources it made, as addresses: `result.artifacts`, at most
20. Forge saves each one as an artifact and attaches it to the ticket, where people see it and
later runs get it in their list (call 2). An address forge already has is reused. An agent type
returns them from its `result` hook ([agent-types.md](agent-types.md)); the engine leaves out
any that forge would refuse, so one bad item cannot cost the whole report. It also leaves out
an address that carries a login (`https://user:password@...`).

None of the built-in types reports artifacts. A ticket holds 20, and people attach their own:
a plan has no address, forge already keeps a code run's pull requests on the ticket, and a
link per review would add one with every review round.

**The answer is the run as forge recorded it,** and that can differ from what was sent:

- Forge records a succeeded run as `failed` when it cannot use the result: a code run with no
  pull request, with one outside the ticket's repositories or with one another ticket holds
  (`invalid code output`), or a review run with no verdict (`invalid review output`). The run
  then exits with an error that names forge's reason, and forge retries it like any failed run.
- A report on a run forge has already ended (for example after its timeout) changes nothing.
  The log says what forge has.

**A refused report is followed by one more,** because a run forge has no end for stays open
until forge times it out:

- **409 on a report with artifacts.** A ticket holds at most 20 artifacts, and forge refuses the
  whole report when the run's would not fit. The run sends the report again with the list moved
  to `result.unsaved_artifacts`: the result is recorded, the links stay in the stored document,
  and nothing is attached. Forge also answers 409 when the ticket's state cannot take the
  report; that one is refused again, and the run exits with an error.
- **400 or 413.** Forge cannot take the document: a checked field is in another shape (possible
  with an agent type of your own), or the document is over 10 MB. The run is reported once more
  with forge's answer as the reason and without its result, task and summary, and exits with an
  error. A succeeded run is reported as `failed`; an `incomplete` or `failed` one keeps its
  status, because forge retries each differently. The full document is still in the pod log.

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
  call 4 the run exits with an error; the output document is still in the pod log. See
  [The report that ends a run](#the-report-that-ends-a-run) for the two refusals that are
  followed by one more report.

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
