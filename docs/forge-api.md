# The forge API

In a software factory, something has to know where each ticket stands and carry one agent's
work to the next. In Forge that service is **the forge API**: an agent run calls it to get
its instructions, to save what it made and to report its state.

This page is about the part of forge's API an agent run calls. This project implements the
client; forge implements the server. The calls are written down in
[../api/forge-api.openapi.yaml](../api/forge-api.openapi.yaml), which follows forge's own
contract (`src/docs/swagger.yaml` in the forge repository).
[../examples/forge-api/server.mjs](../examples/forge-api/server.mjs) is a small in-memory
stand-in you can read, and try the agent against without the real service.

The forge API is optional for a run. Without it, runs still work: see [Without forge](#without-forge).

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
| 3 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with `{"status": "running"}` | agent | After the LLM gateway answered and offers every model of the run, or with the token of an AI plan, before OpenCode starts |
| 4 | `POST /v1/artifacts` | agent | After the result was checked, once for each thing the run made, such as the plan or a screenshot |
| 5 | `PATCH /v1/tickets/{ticketId}/runs/{runId}` with the [output document](output.md) | agent | Last. Its `status` is `succeeded`, `incomplete` or `failed` |

A run with a run code makes one more, see [On a person's AI plan](#on-a-persons-ai-plan), and so does a
run with an MCP code, see [MCP servers from forge](#mcp-servers-from-forge). And while
OpenCode works, the run sends forge what the agent does: see [The events of a run](#the-events-of-a-run).

Every call carries the header `X-Request-Id` with the run's ID. Forge requires it on all of
these routes, and it lets all the calls of one run be followed in forge's logs. The artifact
routes (calls 2 and 4) also carry `X-User-Id: *`: forge wants to know the user behind an
artifact request, and `*` is what it asks an agent to send. The run routes take no user.

## The instructions

Call 1 returns everything the run needs to start, and **forge decides all of it**:

```json
{
  "model": "claude-opus-5-5",
  "effort": "high",
  "subagents": [
    { "name": "dod_scope_checker", "model": "claude-sonnet-5-5", "effort": "low" },
    { "name": "cost_estimator" }
  ],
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
| `task` | The first message the agent gets. Forge words it from the ticket and its pipeline: a build task carries the plan, a run that follows a "changes requested" decision carries the comments, a build run after failed checks (CI) lists them, and a build run for pull requests that conflict with their base branch names them in a "Merge conflicts" section. Whoever starts the Job never writes task text |
| `system_prompt` | Who the agent is. It **replaces** the agent type's own system prompt: the one in the image, and the one in your Helm values. Forge always sends it; a run that gets none keeps the agent type's own |
| `model` | The model the run uses, in place of the default. The default is `claude-opus-5-6`, or what your deployment sets (`llm.defaultModel`, which becomes `LLM_MODEL`). Left out when the ticket's pipeline names none; the run then uses the default. The LLM gateway must offer the model, or the run fails before it is called |
| `effort` | How much the worker reasons: `low`, `medium`, `high`, `xhigh` or `max`. It wins over `settings.reasoningEffort` of `llm.modelOptions`. Left out when the pipeline sets none, or when the model does not support the one it sets; the run then keeps the effort of its deployment, if any |
| `subagents` | The checks and advisors the worker can start, each with a `name` and, when the pipeline sets them, its own `model` and `effort`. Empty or left out when there are none. See [The models of a run](#the-models-of-a-run) |
| `context.ticket.organization` | The GitHub organization the ticket belongs to: its login in lower case. A run stops before it mints a token when its GitHub App is another organization's. Optional with one organization. When the chart has several (`github.organizations`), a run whose ticket names none stops too |
| `context.ticket.repositories` | The repositories the ticket's work is in, `owner/name`. A plan run sets them (see below). A code run gets a write token for exactly these |
| `context.ticket.pull_requests` | The ticket's pull requests, once a code run opened them; `merged` once one is merged. A review run reviews the ones not merged. A code run asks GitHub about the ones not merged: when one is still open it is a **fix run**, which pushes to that pull request's branch and opens no new one |
| `context.ticket.artifacts` | The ticket's artifacts, without their content: see [Artifacts](#artifacts) |

The system prompt is one text forge assembles from the ticket's pipeline: the worker's own
instructions in a `<worker>` block, then a `<check>` or an `<advisor>` block for each agent the
worker is to start as a subagent, then the `<skill>` blocks they name. The engine installs it
as it is.

The engine refuses instructions it cannot use, and stops the run: a `model` that is not one
plain word, an `effort` that is not one of the five, a subagent whose `name` is not one plain word
or is the name of one of OpenCode's own agents (`build`, `plan`, `compaction`, `title`, `summary`,
`general`, `explore`), an artifact id that is not one, or more than 50 artifacts.

Forge answers 404 when the run has no instructions: it does not know the run, the run has
already ended, or its ticket is done or cancelled. The run then fails before any token is
minted or any model is called, so a pod that starts late does not repeat finished work.

### The models of a run

What a subagent runs on depends on which of the two fields forge names for it:

| Forge names | The subagent runs on |
|---|---|
| `model` and `effort` | Both, as named |
| only `model` | That model with **no effort**: none is sent, and the model's own default applies. This is also so when it is the worker's model |
| only `effort` | The worker's model, with that effort |
| neither | The worker's model and the worker's effort |

A model without an effort means no effort because the worker's effort was chosen for the worker's
model: another model may not support it.

The LLM gateway must offer every model of the run. The agent container checks that before OpenCode
starts, and a run that lacks one fails with the model's name. A run on an AI plan does not use the
gateway, so there a model Claude Code does not offer fails only when its agent starts.

The run's log names what each agent runs on, a subagent's effort after a `#`:

```
[agent] type=code model=claude-opus-5-5 effort=high subagents=[dod_scope_checker=claude-sonnet-5-5#low cost_estimator=claude-opus-5-5#high] skills=[...]
```

## On a person's AI plan

Forge can request a run on the Claude plan of the person who created the ticket. The Job then has a
run code (`__RUN_CODE__` in the [Job template](job-template.md)), and the agent container first calls
`GET /v1/tickets/{ticketId}/runs/{runId}/ai-credentials/claude` with it, in the header `X-Run-Code`. The
code stops working once the run is `running`.

- **With a token**, OpenCode runs on the plan, and the LLM gateway is not called at all.
  `LLM_BASE_URL` and `LLM_API_KEY` may then be missing. A run without a token requires both.
- **When the plan cannot pay**, because forge has no token to give (404), Claude refuses it or the plan
  reaches its limit, the run fails with `fallback_reason` in its report ([output.md](output.md)). Forge
  then requests a new run on the gateway.
- **Any other answer without a token** fails the run as usual. A network error or a 5xx is tried 3 times
  first.

## MCP servers from forge

Admins can save remote MCP servers in forge. Forge then sends an `mcp_code` with its request for a
run, the Job has it as `MCP_CODE` (`__MCP_CODE__` in the [Job template](job-template.md)), and the
agent container calls, before it reports `running`:

```
GET /v1/tickets/{ticketId}/runs/{runId}/mcp-servers        X-Mcp-Code: <the code>
{ "servers": [{ "name": "acme-docs", "url": "https://mcp.acme.example/mcp",
                "header": "Authorization", "prefix": "Bearer ", "token": "..." }],
  "unavailable": [{ "name": "old-docs", "reason": "Forge cannot read its token: an admin has to save it again" }] }
```

- The code stops working once the run is `running`.
- Each server is added to OpenCode next to the servers of the Helm values. **On the same name, forge's
  server wins**, and the log says so.
- **It never fails the run.** A refusal, a network error or an answer that does not fit is one warning
  in the log, and the run goes on without these servers. A server with a bad entry, and one under
  `unavailable`, is left out with a warning that names it. `reason` is text for people.
- Without a code, as with a forge that has no MCP servers, nothing is asked.

## The events of a run

While OpenCode works, the engine sends forge short events, so people can follow the run:

```
POST /v1/tickets/{ticketId}/runs/{runId}/events
{ "events": [
  { "seq": 1, "time": "2026-12-28T14:02:10.000Z", "type": "step", "text": "Reading how forge stores model settings" },
  { "seq": 2, "time": "2026-12-28T14:02:14.000Z", "type": "tool", "text": "read src/helpers/env.ts" },
  { "seq": 3, "time": "2026-12-28T14:14:02.000Z", "type": "error", "text": "shell pnpm test (exit code 1)" }
] }                                                                                                  -> 204
```

| `type` | What it is |
|---|---|
| `step` | A sentence by the agent: what it does next and why. The end of every run's prompt asks for one before each new step of the work. The final message is one too |
| `tool` | One tool call: the tool's name, then a file, a search pattern, or the first line of a command |
| `error` | A call that failed, a command that ended with an exit code, or an error of the run. When a run does not succeed, its reason is the last event |

- **What is never sent:** the content of a file, the output of a command, the model's reasoning, and why
  a call failed, as that can quote either. The reason of a failed call is in the pod log. Known secrets
  are hidden first ([security.md](security.md)).
- **When.** Every 5 seconds, and only when there is something new. What is left goes out while the run
  sends its last report, so forge must take events for a short time after a run ended.
- **`seq`** counts up in the run, and is the idempotency key: a batch whose answer was lost is sent again.
  A run has at most 5000 events, a batch at most 500, and a text at most 300 characters.
- **It never slows down or fails a run.** Each request is one attempt of at most 5 seconds. While forge
  is down the newest 500 events are kept and older ones are dropped. After a 4xx answer, for example from
  a forge without this route, the run sends no more. The pod log has one line about the first failure.
- What subagents do is not in the events, as OpenCode does not print it.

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

## Parts: the tasks a plan proposes

A plan can split its work into tasks that share the one plan. People read "task"; the JSON and the
code say `parts`, because a task is already something else here: the text a run starts from. The
plan agent writes them to `_output/plan.json` only when its instructions ask for them, and the
report that ends its run carries them as `result.parts`:

```json
{ "status": "succeeded", "result": {
  "title": "Order status",
  "repositories": ["acme/orders", "acme/shop-ui"],
  "parts": [
    { "title": "Store the status", "description": "Markdown: what this task builds", "done": ["GET returns the status"],
      "repositories": ["acme/orders"], "waits_for": [], "start_by_hand": false },
    { "title": "Show the status", "description": "...", "done": ["The order page shows it"],
      "repositories": ["acme/shop-ui"], "waits_for": [1], "start_by_hand": false }
  ],
  "artifacts": [{ "id": "9c2f4b1e-..." }] } }
```

A part's number is its place in the list, from 1. `waits_for` uses these numbers, and so do errors.

**What the agent checks.** Each of these fails the run, and the error names the part, such as
`_output/plan.json is not valid: parts[1]: unknown repository: acme/nope`:

- `parts` is not a list (`null` is not one either), or an entry is not an object.
- A part's `repositories` is not a list of names, or names a repository that is unknown, archived or
  listed twice in that part. The names are reported as GitHub spells them.

An empty list is left out of the result, like a missing one.

**What is left to forge.** Every other field is passed on as the plan has it, and a missing one is
not an error here: how many parts there can be, their order and the fields each one needs are
forge's rules. The agent also does not check that a part's repositories are in the plan's own list.
Forge stores `result.parts` with the rest of the result, and does not act on it yet.

## Artifacts

An artifact is something a run made or uses, with its whole content: a plan's Markdown, a
design, a data set, a link, whose content is its link, or an image, whose content is a data URL. Forge holds the content. People
attach artifacts to a ticket, and so do runs.

**What a run gets.** `context.ticket.artifacts` lists the ticket's artifacts without their
content. The prepare container reads each one (call 2) and writes it to a file:

- `_input/artifacts/<n>-<type>.md` (`.txt` for data and for a link, whose file holds its address),
  numbered in the ticket's order, the oldest first. An image is decoded: `_input/artifacts/3-image.png`, or `.jpg` or `.webp`.
- `_input/artifacts.md` lists them (type, name, file), and the agent's prompt gets a line about it.
- A ticket without artifacts adds nothing: no file and no line in the prompt.

So the agent reads files and never calls forge itself. An artifact forge does not return, or
one over forge's 1 MB, stops the run in prepare. A `link` whose content is not an `http://` or
`https://` address is filed as `data`, because the agent is told that a link's file holds an
address. So is an `image` whose content is not a base64 data URL of a PNG, JPEG or WebP image.

**What a run hands over.** An agent type returns what the run made from its `result` hook
([agent-types.md](agent-types.md)), with its content. The engine saves each one in forge first
(call 4), and the report then names it by the id forge gave: a report never creates an
artifact.

```
POST /v1/artifacts   { "type": "plan", "name": "Order status", "content": "## Goal\n..." }   -> 201 { "id": "9c2f4b1e-...", ... }
POST /v1/artifacts   { "type": "image", "name": "Screenshot after: Orders, one open order (phone)", "content": "data:image/png;base64,...",
                       "image": { "stage": "after", "screen": "Orders, one open order", "size": "mobile" } }   -> 201 { "id": "4e7d0c9a-...", ... }
PATCH .../runs/{id}  { "status": "succeeded", "result": { "artifacts": [{ "id": "9c2f4b1e-..." }] } }
```

Forge attaches each one to the ticket in the transaction that records the report. Of the
built-in types **plan** hands over its plan, as an artifact of type `plan`, and **code** the
[screenshots](screenshots.md) of a UI change, as artifacts of type `image`. Forge
puts the content of the ticket's latest plan in the build task, and lists it for every later
run.

- A `content` is at most 1 MB and a `name` at most 300 characters. When forge does not save an
  artifact, the run ends as `failed` with forge's answer as the reason, and the rest of its
  result is still reported: without the plan on the ticket, the next run would have nothing to
  follow. The artifacts forge saved before that one are still named in the report, so they are
  attached and not left behind. A screenshot is different: one that forge does not save is a warning and
  the `reason` in `result.screenshots`, and the run's status stays.
- A run that failed for another reason (a timeout, a model error) hands over nothing: a plan
  cut short must not become the ticket's plan.
- An artifact that was saved but whose report never arrived stays in forge, attached to no
  ticket.

## The report that ends a run

Call 5 sends the whole [output document](output.md). Forge stores it as it is and reads three
things from it: `status`, `error` and `result`. Forge refuses a null or empty `error`, so a run
without a reason sends no `error` at all; forge's answer likewise leaves out a field with no value.

A run that got SIGTERM reports `failed` with the error `terminated`, its usage so far and no
`result`. It sends that report once, with a limit of 5 seconds, and exits with 1 whatever forge answers.

**Five fields of `result` have a shape forge fixes.** When the result has them, forge checks
them, and an item with a missing, wrong or extra field makes it refuse the whole report (400):

| Field | An item has exactly | Sent by |
|---|---|---|
| `result.repositories` | a string `owner/name`. One or more, none twice | plan |
| `result.artifacts` | `id`, of an artifact the run saved with call 4. At most 50 | plan, code |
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

- **409 on a report with artifacts.** A ticket holds at most 50 artifacts, and forge refuses the
  whole report when the run's would not fit. The run sends the report again with the list moved
  to `result.unsaved_artifacts`: the rest of the result is recorded and the ids stay in the
  stored document, but nothing is attached. What the run made is then not where the next run
  looks for it, so a succeeded run is sent as `incomplete`, with forge's answer as the reason.
  When every artifact of the report is a screenshot, the run keeps its status and has no error:
  `result.screenshots` then says `saved: 0` and why.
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
- **No report at all.** A pod that is killed without warning (out of memory, node lost) reports
  nothing, and neither does one that is stopped while it still prepares. A run stopped later, also
  by the Job's deadline, does send a report, but only once. Whoever creates the Jobs must watch them for that case.
- **The same report twice.** The client retries every numbered call up to 3 times on a network error or a 5xx
  answer, and the report that ends a run up to 8 times over about half a minute: it carries the
  work of a whole run. Only the report of a run that got SIGTERM is sent once. Treat the run ID as the idempotency key: answer a repeated status, and any report on a
  run that has already ended, with 200 and change nothing.
- **A 4xx answer is final.** It ends the sending of events, and nothing else. On calls 1 to 3 it stops the run before any model is called. On
  call 4 the run ends as `failed`, unless the artifact is a screenshot. On call 5 the run exits with an error; the output document is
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

Only the calls for a plan's token and for the MCP servers carry a credential, a code of the run: forge
does not ask for one on the other routes. Forge runs in the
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
