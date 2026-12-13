---
name: review-threads
description: Use when reviewing a pull request: how to list its review threads, post a review with inline comments, reply on a thread and resolve one, with gh api.
---

# Review threads on GitHub

Every command below runs with `gh api` and the run's token. `<owner>`, `<name>` and `<number>` come from the pull request URL `https://github.com/<owner>/<name>/pull/<number>`.

## List the review threads

```sh
gh api graphql -f owner=<owner> -f name=<name> -F number=<number> -f query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { author { login } body url } }
        }
      }
    }
  }
}'
```

A thread's first comment says who opened it. GraphQL shows a GitHub App's login without the `[bot]` suffix, so compare logins ignoring case and a trailing `[bot]`.

## Post a review with inline comments

Write the review to a file under /tmp and post it:

```sh
gh api repos/<owner>/<name>/pulls/<number>/reviews --input /tmp/review.json
```

```json
{
  "event": "COMMENT",
  "body": "## Verdict\n…",
  "comments": [
    { "path": "src/orders.ts", "line": 42, "side": "RIGHT", "body": "[blocker] …" }
  ]
}
```

- `event` is always `COMMENT`. Never `APPROVE` or `REQUEST_CHANGES`.
- `line` is the line number in the new version of the file, and it must be inside the diff (`gh pr diff <url>`). If one comment's line is not in the diff, GitHub refuses the whole review with a 422. Check every line before posting, and put the findings on lines outside the diff in `body` instead, with their file and line.
- One review per pull request per run. Every finding goes into it: don't post comments one by one.

## Reply on a thread

```sh
gh api graphql -f thread=<thread id> -F body=@/tmp/reply.md -f query='
mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { url } }
}'
```

## Resolve a thread

```sh
gh api graphql -f thread=<thread id> -f query='
mutation($thread: ID!) { resolveReviewThread(input: { threadId: $thread }) { thread { isResolved } } }'
```
