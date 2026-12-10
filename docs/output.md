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
  "error": null,
  "task": "Add the ability to create new user types.",
  "summary": "The agent's final message.",
  "result": {},
  "artifacts": [],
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

`error` says why the status is not `succeeded`. A failed run can still carry a `result`, for
example pull requests the agent opened before it timed out.

## Results

**plan**

```json
{ "title": "Custom user types",
  "repos": [
    { "repo": "acme/users-service", "access": "write", "base": null, "changes": "Add the user type model and its endpoints." },
    { "repo": "acme/shared-types", "access": "read", "base": null, "changes": "Defines the shared DTOs." } ],
  "plan_md": "## Goal\n..." }
```

`repos` is exactly the access the code agent gets. Repository names are spelled as GitHub
spells them. The run fails if the plan names a repository the organization does not have, names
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
    { "repo": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87",
      "title": "[agent] Custom user types", "draft": true, "state": "open" } ],
  "unpublished": [] }
```

`pull_requests` is read from GitHub, not from what the model reported. `unpublished` lists
repositories with uncommitted changes, commits without a pull request, or commits that were not
pushed: the pull request's head on GitHub is not the clone's last commit. Any entry makes the
run `incomplete`. `draft` is reported as GitHub has it and is not enforced.

**review**

```json
{ "reviews": [
    { "repo": "acme/users-service", "number": 87, "url": "https://github.com/acme/users-service/pull/87",
      "verdict": "request_changes", "summary": "The new endpoint has no authorization check.",
      "review_url": "https://github.com/acme/users-service/pull/87#pullrequestreview-1" } ],
  "missing": [] }
```

`verdict` is `approve`, `request_changes` or `comment`. It is the agent's opinion, for you or
your factory to act on. On GitHub the agent only posts a comment review: it never approves or
blocks a pull request. `missing` lists pull requests that got no review from the GitHub App
during the run; a review by anyone else does not count. Any entry makes the run `incomplete`.

## Where it goes

- To the State API, as the body of the report that ends the run, when one is configured.
- To the pod log, between the lines `===== AGENT OUTPUT BEGIN` and `===== AGENT OUTPUT END`.
  `node src/launch.ts output <run-id>` prints it. If you read the log yourself, take the last
  such block: text the model wrote earlier in the log can contain the same lines.
- The first line of the outcome is the pod's termination message, visible in `kubectl describe pod`.

The JSON Schema of the document is in [../api/state-api.openapi.yaml](../api/state-api.openapi.yaml).
