# The forge API

In a software factory, something has to know where each ticket stands and carry one agent's
work to the next. In Grey-Mother that service is **forge**: an agent run calls forge to get
its instructions, to save what it made and to report its state.

This page is about the part of forge's API an agent run calls. This project implements the
client; forge implements the server. The calls are written down in
[../api/forge-api.openapi.yaml](../api/forge-api.openapi.yaml), which follows forge's own
contract (`src/docs/swagger.yaml` in the forge repository).
[../examples/forge-api/server.mjs](../examples/forge-api/server.mjs) is a small in-memory
stand-in you can read, and try the agent against without the real service.

Forge is optional for a run. Without it, runs still work: see [Without forge](#without-forge).

## A run is a resource

Forge creates a run before its Job starts: it creates the run, and then asks the controller
for a Job with that run's ID. So forge already knows which ticket and which agent type a run
belongs to, and the pod only reads and reports on the run it was started for:
`/v1/tickets/{ticketId}/runs/{runId}`.

## The calls

All of them are made by the engine, outside OpenCode. They never depend on the model
remembering to make them.

| # | Call | Made by | When |
|---|---|---|---|
| 1 | `GET /v1/tickets/{ticketId}/runs/{runId}/instructions` | prepare | Before any token is minted. Every agent type makes it |
| 2 | `GET /v1/artifacts/{artifactId}` | prepare | Right after call 1, once for each artifact of the ticket |
| 3 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with `{"status": "running"}` | agent | After the LLM gateway check passed, or with the token of an AI plan, before OpenCode starts |
| 4 | `POST /v1/artifacts` | agent | After the result was checked, once for each thing the run made, such as the plan |
| 5 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with the [output document](output.md) | agent | Last. Its `status` is `succeeded`, `incomplete` or `failed` |

A run with a run code makes one more: see [On a person's AI plan](#on-a-persons-ai-plan).

Every call carries the header `X-Request-Id` with the run's ID. Forge requires it on all of
these routes, and it lets all the calls of one run be followed in forge's logs. The artifact
routes (calls 2 and 4) also carry `X-User-Id: *`: forge wants to know the user behind an
artifact request, and `*` is what it asks an agent to send. The run routes take no user.

## The instructions

Call 1 returns everything the run needs to start, and **forge decides all of it**:

```json
{
  "model": "claude-opus-5-5",
  "context": { "ticket": {
    "id": "5d1c7a2e-...", "key": "GM-042", "type": "chore", "tags": [],
    "repositories": ["acme/orders"],
    "pull_requests": [{ "repository": "acme/orders", "number": 87, "url": "https://github.com/acme/orders/pull/87" }],
    "artifacts": [{ "id": "9c2f4b1e-...", "type": "plan", "name": "Plan for the order status endpoint" }] } },
  "task": "Implement ticket GM-042. Follow its plan, when it has one. ...",
  "system_prompt": "# The build station ..."
}
```

| Field | What the run does with it |
|---|---|
| `task` | The first message the agent gets. Forge words it from the ticket and its pipeline: a build task carries the plan, a run that follows a "changes requested" decision carries the comments, and a build run after failed checks (CI) lists them. Whoever starts the Job never writes task text |
| `system_prompt` | Who the agent is. It **replaces** the agent type's own system prompt: the one in the image, and the one in your Helm values. Forge always sends it; a run that gets none keeps the agent type's own |
| `model` | The model the run uses, in place of the default. The default is `claude-opus-5-5`, or what your deployment sets (`llm.defaultModel`, which becomes `LLM_MODEL`). Left out when the ticket's pipeline names none; the run then uses the default. The LLM gateway must offer the model, or the run fails before it is called |
| `context.ticket.organization` | The GitHub organization the ticket belongs to: its login in lower case. A run stops before it mints a token when its GitHub App is another organization's. Optional with one organization. When the chart has several (`github.organizations`), a run whose ticket names none stops too |
| `context.ticket.repositories` | The repositories the ticket's work is in, `owner/name`. A plan run sets them (see below). A code run gets a write token for exactly these |
| `context.ticket.pull_requests` | The ticket's pull requests, once a code run opened them; `merged` once one is merged. A review run reviews the ones not merged. A code run asks GitHub about the ones not merged: when one is still open it is a **fix run**, which pushes to that pull request's branch and opens no new one |
| `context.ticket.artifacts` | The ticket's artifacts, without their content: see [Artifacts](#artifacts) |

The system prompt is one text forge assembles from the ticket's pipeline: the worker's own
instructions in a `<worker>` block, then a `<check>` or an `<advisor>` block for each agent the
worker is to start as a subagent, then the `<skill>` blocks they name. The engine installs it
as it is.

The engine refuses instructions it cannot use, and stops the run: a `model` that is not one
plain word, an artifact id that is not one, or more than 20 artifacts.

Forge answers 404 when the run has no instructions: it does not know the run, the run has
already ended, or its ticket is done or cancelled. The run then fails before any token is
minted or any model is called, so a pod that starts late does not repeat finished work.

## On a person's AI plan

Forge can request a run on the Claude plan of the person who created the ticket. The Job then has a
run code (`__RUN_CODE__` in the [Job template](job-template.md)), and the agent container first calls
`GET /v1/tickets/{ticketId}/runs/{runId}/ai-credentials/claude` with it, in the header `X-Run-Code`. The
code stops working once the run is `running`.

- **With a token**, OpenCode runs on the plan, and the LLM gateway is not called at all.
- **When the plan cannot pay**, because forge has no token to give (404), Claude refuses it or the plan
  reaches its limit, the run fails with `fallback_reason` in its report ([output.md](output.md)). Forge
  then requests a new run on the gateway.
- **Any other answer without a token** fails the run as usual. A network error or a 5xx is tried 3 times
  first.

## Repositories: the plan run names them

The plan agent works out which repositories a ticket's change is in. It reports them in the
report that ends its run, as `result.repositories`:

```json
{ "status": "succeeded", "result": { "title": "Order status", "repositories": ["acme/orders"], "artifacts": [{ "id": "9c2f4b1e-..." }] } }
```

Forge replaces the ticket's repositories with that list, before the ticket moves on. Every
later run of the ticket gets them in `context.ticket.repositories`, and its prepare container
decides from them, and from the ticket's pull requests, what to clone and which tokens to mint.
Forge reads `result.repositories` only from a succeeded plan run, and refuses an empty list: a
plan that changes no repository sends none, and ends as `incomplete`.

## Artifacts

An artifact is something a run made or uses, with its whole content: a plan's Markdown, a
design, a data set, or a link, whose content is its link. Forge holds the content. People
attach artifacts to a ticket, and so do runs.

**What a run gets.** `context.ticket.artifacts` lists the ticket's artifacts without their
content. The prepare container reads each one (call 2) and writes it to a file:

- `_input/artifacts/<n>-<type>.md` (`.txt` for data and for a link, whose file holds its address),
  numbered in the ticket's order, the oldest first.
- `_input/artifacts.md` lists them (type, name, file), and the agent's prompt gets a line about it.
- A ticket without artifacts adds nothing: no file and no line in the prompt.

So the agent reads files and never calls forge itself. An artifact forge does not return, or
one over forge's 1 MB, stops the run in prepare. A `link` whose content is not an `http://` or
`https://` address is filed as `data`, because the agent is told that a link's file holds an
address.

**What a run hands over.** An agent type returns what the run made from its `result` hook
([agent-types.md](agent-types.md)), with its content. The engine saves each one in forge first
(call 4), and the report then names it by the id forge gave: a report never creates an
artifact.

```
POST /v1/artifacts   { "type": "plan", "name": "Order status", "content": "## Goal\n..." }   -> 201 { "id": "9c2f4b1e-...", ... }
PATCH .../runs/{id}  { "status": "succeeded", "result": { "artifacts": [{ "id": "9c2f4b1e-..." }] } }
```

Forge attaches each one to the ticket in the transaction that records the report. Of the
built-in types only **plan** hands one over: its plan, as an artifact of type `plan`. Forge
puts the content of the ticket's latest plan in the build task, and lists it for every later
run.

- A `content` is at most 1 MB and a `name` at most 300 characters. When forge does not save an
  artifact, the run ends as `failed` with forge's answer as the reason, and the rest of its
  result is still reported: without the plan on the ticket, the next run would have nothing to
  follow. The artifacts forge saved before that one are still named in the report, so they are
  attached and not left behind.
- A run that failed for another reason (a timeout, a model error) hands over nothing: a plan
  cut short must not become the ticket's plan.
- An artifact that was saved but whose report never arrived stays in forge, attached to no
  ticket.

## The report that ends a run

Call 5 sends the whole [output document](output.md). Forge stores it as it is and reads three
things from it: `status`, `error` and `result`. Forge refuses a null or empty `error`, so a run
without a reason sends no `error` at all; forge's answer likewise leaves out a field with no value.

**Five fields of `result` have a shape forge fixes.** When the result has them, forge checks
them, and an item with a missing, wrong or extra field makes it refuse the whole report (400):

| Field | An item has exactly | Sent by |
|---|---|---|
| `result.repositories` | a string `owner/name`. One or more, none twice | plan |
| `result.artifacts` | `id`, of an artifact the run saved with call 4. At most 20 | plan |
| `result.pull_requests` | `repository`, `number`, `url` (`https://`) | code |
| `result.reviews` | `repository`, `number`, `verdict` | review |
| `result.risk` | `level` (`R0` to `R3`), `reason`. One object, not a list | none of the built-in types |

Everything else in the result belongs to the agent type.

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
  to `result.unsaved_artifacts`: the rest of the result is recorded and the ids stay in the
  stored document, but nothing is attached. What the run made is then not where the next run
  looks for it, so a succeeded run is sent as `incomplete`, with forge's answer as the reason.
  Forge also answers 409 when the ticket's state cannot take the report; that one is refused
  again, and the run exits with an error.
- **400 or 413.** Forge cannot take the document: a checked field is in another shape (possible
  with an agent type of your own), an artifact id is not one forge has, or the document is over
  10 MB. The run is reported once more with forge's answer as the reason and without its
  result, task and summary, and exits with an error. A succeeded run is reported as `failed`; an
  `incomplete` or `failed` one keeps its status, because forge retries each differently. The
  full document is still in the pod log.

## What forge must expect

- **An answer to `running` that is not `running`.** Forge answers 200 and changes nothing for a
  run it has already ended, for example when the ticket was cancelled after prepare. Its answer
  is the run as it has it, so the agent container reads the status: anything but `running`
  stops the run before the model is called.
- **An end without `running`.** When preparation fails, the agent container never starts. The
  prepare container then reports the output document with status `failed`. The same happens when
  the LLM gateway check fails.
- **No report at all.** A pod that is killed (out of memory, node lost, the Job's deadline)
  reports nothing. Whoever creates the Jobs must watch them for that case.
- **The same report twice.** The client retries up to 3 times on a network error or a 5xx
  answer, and the report that ends a run up to 8 times over about half a minute: it carries the
  work of a whole run. Treat the run ID as the idempotency key: answer a repeated status, and any report on a
  run that has already ended, with 200 and change nothing.
- **A 4xx answer is final.** On calls 1 to 3 it stops the run before any model is called. On
  call 4 the run ends as `failed`. On call 5 the run exits with an error; the output document is
  still in the pod log. See [The report that ends a run](#the-report-that-ends-a-run) for the
  two refusals that are followed by one more report.
- **The same artifact twice.** The retry applies to call 4 too, and forge keeps no artifact
  unique: when an answer is lost, the artifact exists twice and the report names one of them.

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

Only the call for a plan's token carries a credential, the run code: forge does not ask for one on the
other routes. Forge runs in the
same namespace as the agent pods and is not exposed outside the cluster, so what limits who can
make these calls is the network, not a token. See [security.md](security.md) for what that
leaves open.

## Without forge

Leave `forge.url` empty. Then:

- The task comes from the key `task` of the run's input ConfigMap, `<run-id>-input`.
- The previous run's output document, `input.json` in the same ConfigMap, stands in for the
  ticket: its `result.repositories` are the repositories, its `result.pull_requests` the pull
  requests, and its `result.artifacts` the artifacts. The launcher puts it there:
  `--from <run-id>` reads it from that run's pod log, `--input <file>` from a file.
- There is nowhere to save an artifact, so the output document carries each one whole, content
  included: `result.artifacts` is then a list of `{ type, name, content }`. That is how a plan
  reaches the code run after it.
- The system prompt is the one in your Helm values, or the image's; the model is `--model`.
- The output document is printed in the pod log only.
