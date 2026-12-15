# The output document

Every run ends with one JSON document. Its shape is the same for every agent type; only
`result` differs. It is what the next agent receives as input.

```json
{
  "version": 1,
  "run_id": "code-20261205-101500-a3f2",
  "ticket_id": "FAC-12",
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
example pull requests the agent opened before it timed out. A run that failed before a result existed has no `result`,
and one where the model never ran has no `usage`. No field is ever `null`, except `ticket_id` for a run started by hand.

## Results

`result` is defined by the agent type. Four of its fields are also read by forge, which fixes
their shape: `pull_requests`, `reviews`, `artifacts` and `risk`. An item of these lists has
exactly the fields shown here. See [forge-api.md](forge-api.md#the-report-that-ends-a-run).

**plan**

```json
{ "title": "Custom user types",
  "repos": [
    { "repo": "acme/users-service", "access": "write", "changes": "Add the user type model and its endpoints." },
    { "repo": "acme/shared-types", "access": "read", "changes": "Defines the shared DTOs." } ],
  "plan_md": "## Goal\n..." }
```

`repos` is exactly the access the code agent gets. Repository names are spelled as GitHub
spells them. An entry has a `base` branch only when the plan names one; without it, the code
agent starts from the repository's default branch. The run fails if the plan names a repository the organization does not have, names
one twice, or marks an archived one `write`.

A plan that changes no repository (no entry with access `write`, or an empty list) makes the
run `incomplete`. It is what the plan agent writes when the task needs no code change or cannot
be done. The result still carries the plan, which says why, but the run is not a success: the
code agent has nothing to implement and refuses to start from such a plan. So a succeeded plan
always has at least one repository to change, and a person decides what happens to the others.

**code**

```json
{ "branch": "agent/code-20261205-101500-a3f2",
  "pull_requests": [
    { "repo": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87" } ],
  "unpublished": [] }
```

`pull_requests` is read from GitHub, not from what the model reported. `unpublished` lists
repositories with uncommitted changes, commits without a pull request, or commits that were not
pushed: the pull request's head on GitHub is not the clone's last commit. Any entry makes the
run `incomplete`. A pull request's title, and whether it is a draft, open or merged, are not in
the document: they change after the run, so whoever needs them asks GitHub. The run's log has
them as they were, and warns about a pull request that is not a draft.

**review**

```json
{ "reviews": [
    { "repo": "acme/users-service", "number": 87, "verdict": "request_changes" } ],
  "details": [
    { "repo": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87",
      "summary": "The new endpoint has no authorization check.",
      "review_url": "https://github.com/acme/users-service/pull/87#pullrequestreview-1" } ],
  "missing": [] }
```

`verdict` is `approve`, `request_changes` or `comment`. It is the agent's opinion, for you or
your factory to act on. On GitHub the agent only posts a comment review: it never approves or
blocks a pull request. `details` has the rest for each review, in the same order: the agent's
summary and the review it posted. `missing` lists pull requests that got no review from the
GitHub App during the run; a review by anyone else does not count. Any entry makes the run
`incomplete`.

A pull request that is merged or closed on GitHub when the run starts is not reviewed and gets
no entry.

## Where it goes

- To forge, as the body of the report that ends the run, when `forge.url` is set.
- To the pod log, between the lines `===== AGENT OUTPUT BEGIN` and `===== AGENT OUTPUT END`.
  `node src/launch.ts output <run-id>` prints it. If you read the log yourself, take the last
  such block: text the model wrote earlier in the log can contain the same lines.
- The first line of the outcome is the pod's termination message, visible in `kubectl describe pod`.

The JSON Schema of the document is in [../api/forge-api.openapi.yaml](../api/forge-api.openapi.yaml).
