// The only two GitHub calls fix mode needs: list a pull request's review threads and reply on one.
// The queries are fixed here, so the model never writes GraphQL and `gh api` stays denied.
//   node review-threads.mjs list <pull request url>
//   node review-threads.mjs reply <thread id> <file with the reply>
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const LIST = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) {
    nodes { id isResolved path line comments(first: 50) { nodes { author { login } body } } } } } } }`;
const REPLY = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { url } } }`;

function graphql(query, variables) {
  const { status, error } = spawnSync('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query, variables }),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (error) console.error(`could not run gh: ${error.message}`);
  process.exitCode = status ?? 1;
}

const [command, target = '', file] = process.argv.slice(2);
const url = /^https:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(target);
if (command === 'list' && url) graphql(LIST, { owner: url[1], name: url[2], number: Number(url[3]) });
else if (command === 'reply' && target && file) graphql(REPLY, { thread: target, body: readFileSync(file, 'utf8') });
else {
  console.error('usage: review-threads.mjs list <pull request url> | reply <thread id> <file>');
  process.exitCode = 2;
}
