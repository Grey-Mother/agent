# The output document

Every run ends with one JSON document. Its shape is the same for every agent type; only
`result` differs. With forge it is the report that ends the run, and forge passes what the next
run needs on to it. Without forge it is what the next agent receives as input.

```json
{
  "version": 1,
  "run_id": "5d0f7a3c-91b2-4e6a-b8c4-2f1e9a7d6c30",
  "ticket_id": "35c396a1-bff2-46c2-9354-3b5216996597",
  "agent_type": "code",
  "status": "succeeded",
  "task": "Add the ability to create new user types.",
  "summary": "The agent's final message.",
  "result": {},
  "usage": { "model": "claude-opus-5-5", "steps": 41, "input_tokens": 512000, "output_tokens": 18400,
             "reasoning_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "cost": 3.12, "errors": 0 },
  "started_at": "2026-12-05T10:15:04.000Z",
  "finished_at": "2026-12-05T10:41:37.000Z"
}
```

## Status

| Status | Meaning | Pod exit code |
|---|---|---|
| `succeeded` | The work is done and the check passed | 0 |
| `incomplete` | The agent finished, but the check found work that was not delivered. The `result` says what exists | 1 |
| `failed` | The run did not finish: timeout, model error, invalid output, failed preparation | 1 |

`error` says why the status is not `succeeded`, and is left out when it is. A failed run can still carry a `result`, for
example pull requests the agent opened before it timed out. It hands over no artifacts, so a plan cut short by a timeout
never becomes the ticket's plan. A run that failed before a result existed has no `result`,
and one where the model never ran has no `usage`. No field is ever `null`, except `ticket_id` for a run started by hand.

A run on a person's AI plan that failed because the plan could not pay has a `fallback_reason`:
`no_token` when forge had no token to give, `refused` when Claude did not take the token, `limit` when
the plan reached its limit.

## Results

`result` is defined by the agent type. Seven of its fields are also read by forge, which fixes
their shape: `repositories`, `workflow_files`, `artifacts`, `pull_requests`, `nothing_to_change`,
`reviews` and `risk`. An item of these
lists has exactly the fields shown here. See [forge-api.md](forge-api.md#the-report-that-ends-a-run).

**plan**

```json
{ "title": "Custom user types",
  "repositories": ["acme/users-service", "acme/audit-service"],
  "artifacts": [{ "id": "9c2f4b1e-7a3d-4c58-b6e0-1f5a8d3c2b47" }] }
```

`repositories` are the repositories the plan changes. Forge sets the ticket's repositories from
them, so they are exactly the access the code agent gets. Their names are spelled as GitHub
spells them. The run fails if the plan names a repository the organization does not have, names
one twice, or names an archived one.

The plan itself is not in the result. The run saves it in forge as an artifact of type `plan`,
named after the plan's title, and `artifacts` names it by the id forge gave. Forge attaches it
to the ticket and puts its content in the task of the code run. Without forge there is nowhere
to save it, so the item is the artifact itself: `{ "type": "plan", "name": "...", "content": "## Goal\n..." }`.

A plan that changes no repository makes the run `incomplete`, and its result has no
`repositories`. It is what the plan agent writes when the task needs no code change or cannot
be done. The plan is still saved, and it says why, but the run is not a success: the code agent
has nothing to implement. So a succeeded plan always names at least one repository to change.

A plan that creates, changes or deletes files under `.github/workflows/` makes the run `incomplete`
too, whatever repositories it names, because no agent can push them. Its result lists them, and
`error` names them for the person who makes the change by hand. The field is left out when there are none:

```json
{ "workflow_files": [{ "repository": "acme/users-service", "path": ".github/workflows/pr-check.yml" }] }
```

The run fails when an entry names a repository the organization does not have or a path that is not
under `.github/workflows/`, when a file is listed twice, or when there are more than 100.

**code**

```json
{ "branch": "agent/35c396a1-bff2-46c2-9354-3b5216996597",
  "pull_requests": [
    { "repository": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87" } ],
  "unpublished": [] }
```

`pull_requests` is read from GitHub, not from what the model reported. `unpublished` lists
repositories with uncommitted changes, commits without a pull request, or commits that were not
pushed: the pull request's head on GitHub is not the clone's last commit. Any entry makes the
run `incomplete`. A pull request's title, and whether it is a draft, open or merged, are not in
the document: they change after the run, so whoever needs them asks GitHub. The run's log has
them as they were, and a first build warns about a pull request that is not a draft
(forge marks them ready after it).

`branch` is `agent/<ticket-id>`, or `agent/<run-id>` for a run without a ticket. When a
repository's pull request from the ticket's branch was merged or closed, the build uses
`agent/<run-id>` there, so the branches can differ per repository: `branch` is then the one of
the first repository.

A repository counts as changed when it differs from its default branch, not when this run added a
commit. So a build that continues earlier work and adds nothing is still `incomplete` without a
pull request, and a repository with only empty commits, such as a saved status, has no changes.

A first build that finds the plan's change already on the default branch changes nothing and says
why in `_output/nothing-to-change.md`. When no repository has work or a pull request, the run is
`incomplete` with `"nothing_to_change": { "reason": "..." }` in its result, cut to 1,500 characters,
and `error` is `nothing to change: <reason>`. Forge then stops the ticket for a person instead of
retrying. With work or a pull request, and in a fix run, the file is ignored and the log warns.
Without the file, such a run is `succeeded` with no pull requests, which forge records as `failed`.

When a run is `failed` or `incomplete`, the engine pushes what is left to the run's branch before
it reports. That changes neither the status nor the error; the log says what was saved, or why
it could not be.

In a fix run, `branch` is the branch of the pull requests the run pushed to, and
`pull_requests` are those same pull requests. A run is a fix run when GitHub still has a pull
request of the ticket open; one that was closed there, merged or not, is not fixed, and when
none is open the run is a first build.

**review**

```json
{ "reviews": [
    { "repository": "acme/users-service", "number": 87, "verdict": "request_changes" } ],
  "details": [
    { "repository": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87",
      "summary": "The new endpoint has no authorization check.",
      "review_url": "https://github.com/acme/users-service/pull/87#pullrequestreview-1" } ],
  "missing": [] }
```

The agent writes its verdicts to `_output/review.json`, one entry per pull request, naming it by `repository` (`repo`, as
forge's reviewer prompt says, is read too). `verdict` is `approve`, `request_changes` or `comment`. It is the agent's opinion, for you or
your factory to act on. On GitHub the agent only posts a comment review: it never approves or
blocks a pull request. `details` has the rest for each review, in the same order: the agent's
summary and the review it posted. `missing` lists pull requests that got no review from the
GitHub App during the run; a review by anyone else does not count. Any entry makes the run
`incomplete`.

A pull request forge has seen merged, or that is merged or closed on GitHub when the run
starts, is not reviewed and gets no entry.

## Where it goes

- To forge, as the body of the report that ends the run, when `forge.url` is set. What the run
  made goes there first, each as an artifact with its content.
- To the pod log, between the lines `===== AGENT OUTPUT BEGIN` and `===== AGENT OUTPUT END`.
  `node src/launch.ts output <run-id>` prints it. If you read the log yourself, take the last
  such block: text the model wrote earlier in the log can contain the same lines.
- The first line of the outcome is the pod's termination message, visible in `kubectl describe pod`.

The JSON Schema of the document is in [../api/forge-api.openapi.yaml](../api/forge-api.openapi.yaml).
