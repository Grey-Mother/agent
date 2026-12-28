#!/usr/bin/env node
// A minimal stand-in for forge: the calls an agent run makes to it (api/forge-api.openapi.yaml),
// for trying the agent out without the real service.
// It keeps everything in memory and knows one chain: plan -> code -> review.
// It checks a report's result the way forge does, keeps the artifacts a run saves, puts them
// on the ticket, and sets the ticket's repositories from a plan run's report.
// It does not do what forge does with a result afterwards (gates, merging, retries), and its
// system prompt and task wording are one line each, not a pipeline's.
// It is an example, not something to run a factory on: that is what forge itself is for.
//
//   node examples/forge-api/server.mjs            # listens on :8080
//   PORT=9000 node examples/forge-api/server.mjs
//
// A run reports on a run the server already knows. How runs come to exist is the server's own
// business and not part of the contract; this example has one extra call for it:
//
//   T=35c396a1-bff2-46c2-9354-3b5216996597     any id names a ticket here; forge's are UUIDs
//   curl -X POST localhost:8080/v1/tickets/$T/runs -H 'Content-Type: application/json' -H 'X-Request-Id: me' \
//     -d '{"agent_type": "plan", "task": "Add GET /orders/:id/status."}'
//   -> {"run_id": "<a UUID>"}    start the Job with: --ticket $T --run-id <that UUID>
//
// Then create a code run the same way (no task needed), and a review run after that: each gets
// what the run before it reported.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
const ENDED = ['succeeded', 'incomplete', 'failed'];
/** A ticket holds at most this many artifacts. */
const MAX_ARTIFACTS = 20;
/** Who the agent is, per agent type. Forge assembles this from its pipeline file; here it is one line. */
const SYSTEM_PROMPTS = {
  plan: '# The plan station\n\n<worker>\nYou are a software architect. Write _output/plan.md and _output/plan.json ({ "title": "...", "repositories": ["<org>/<name>"] }).\n</worker>',
  code: '# The build station\n\n<worker>\nYou are a coding agent. Implement the plan in your task and open a draft pull request in every repository you change.\n</worker>',
  review: '# The review station\n\n<worker>\nYou are a code reviewer. Post one comment review on each pull request and write _output/review.json ({ "reviews": [{ "repo": "<org>/<name>", "verdict": "approve", "summary": "..." }] }).\n</worker>',
};

/** artifact id -> { id, type, name, content } */
const artifacts = new Map();
/** ticket id -> { task, repositories, pull_requests, artifacts: [artifact id], runs: Map<run id, { agent_type, status, output }> } */
const tickets = new Map();
const ticket = (id) => tickets.get(id) ?? tickets.set(id, { task: '', repositories: [], pull_requests: [], artifacts: [], runs: new Map() }).get(id);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value) => Number.isInteger(value) && value >= 1;
const isText = (value) => typeof value === 'string';
/** A closed object: every field passes its check, and there is no other field. */
const closed = (item, fields) => isObject(item) && Object.keys(item).every((key) => key in fields) && Object.entries(fields).every(([key, check]) => check(item[key]));
const ARTIFACT_TYPES = ['plan', 'design', 'data', 'link'];
const CREATE_ARTIFACT = {
  type: (v) => ARTIFACT_TYPES.includes(v),
  name: (v) => isText(v) && v.length >= 1 && v.length <= 300,
  content: (v) => isText(v) && v.length >= 1 && v.length <= 1048576,
};
const REPORTED_ARTIFACT = { id: isText };
const REVIEW = { repository: isText, number: isId, verdict: (v) => ['approve', 'request_changes', 'comment'].includes(v) };
const PULL_REQUEST = { repository: isText, number: isId, url: (v) => isText(v) && /^https:\/\//.test(v) };
const RISK = { level: (v) => ['R0', 'R1', 'R2', 'R3'].includes(v), reason: isText };
const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

/**
 * Why a run report is refused with 400, or '' when it is taken. Forge checks five fields of
 * `result`, each with a closed shape, and nothing else of the document.
 */
function reportProblem(body) {
  if (body?.status !== 'running' && !ENDED.includes(body?.status)) return 'unknown status';
  if (body.error !== undefined && (!isText(body.error) || !body.error)) return 'error must be a string of at least 1 character';
  const { result } = body;
  if (!isObject(result)) return '';
  if (body.status === 'running' && result.artifacts !== undefined) return 'a running report cannot have result.artifacts';
  const list = (name, fields, max = Infinity) =>
    result[name] === undefined || (Array.isArray(result[name]) && result[name].length <= max && result[name].every((item) => closed(item, fields)));
  if (!list('artifacts', REPORTED_ARTIFACT, MAX_ARTIFACTS)) return `result.artifacts: at most ${MAX_ARTIFACTS} items, each exactly { id }`;
  const unknown = (result.artifacts ?? []).find((a) => !artifacts.has(a.id));
  if (unknown) return `Artifact '${unknown.id}' does not exist`;
  if (!list('reviews', REVIEW)) return 'result.reviews: each item exactly { repository, number, verdict }';
  if (!list('pull_requests', PULL_REQUEST)) return 'result.pull_requests: each item exactly { repository, number, url }';
  if (result.risk !== undefined && !closed(result.risk, RISK)) return 'result.risk: exactly { level, reason }';
  const repos = result.repositories;
  if (repos !== undefined && !(Array.isArray(repos) && repos.length >= 1 && repos.every((r) => isText(r) && REPOSITORY.test(r)) && new Set(repos).size === repos.length)) {
    return 'result.repositories: one or more owner/name, none twice';
  }
  return '';
}

/** An artifact without its content: how a ticket, a run's context and a stored result list it. */
const summary = (id) => ({ id, type: artifacts.get(id).type, name: artifacts.get(id).name });

/** What a run of this agent type is asked to do. Forge words it from its pipeline; a build task carries the plan. */
function taskFor(agentType, found) {
  const plan = found.artifacts.map((id) => artifacts.get(id)).filter((a) => a.type === 'plan').at(-1);
  if (agentType === 'code') return `Implement this ticket. Follow its plan, when it has one.\n\n${found.task}\n\n## Plan\n${plan?.content ?? '(none)'}\n\n## Repositories\n${found.repositories.join('\n') || '(none)'}`;
  if (agentType === 'review') return `Review the pull requests of this ticket against it.\n\n${found.task}`;
  return found.task;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const url = new URL(req.url, 'http://localhost');
    console.log(`${req.method} ${url.pathname}`);
    let body;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { description: 'the body is not JSON' });
      }
    }
    if (!req.headers['x-request-id']) return send(res, 400, { description: 'X-Request-Id is required' });

    // Artifacts: a run saves what it made, with its content, and reads what the ticket has. Forge wants to know who asks.
    const artifact = /^\/v1\/artifacts(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (artifact) {
      if (!req.headers['x-user-id']) return send(res, 400, { description: 'X-User-Id is required' });
      if (req.method === 'POST' && !artifact[1]) {
        if (!closed(body, CREATE_ARTIFACT)) return send(res, 400, { description: 'an artifact is exactly { type, name, content }: a name of 1 to 300 characters, a content of 1 character to 1 MB' });
        const id = randomUUID();
        artifacts.set(id, { id, ...body });
        console.log(`  saved a ${body.type}: ${JSON.stringify(body.name)} (${id})`);
        return send(res, 201, artifacts.get(id));
      }
      if (req.method === 'GET' && artifact[1]) {
        const found = artifacts.get(decodeURIComponent(artifact[1]));
        return found ? send(res, 200, found) : send(res, 404, { description: 'no such artifact' });
      }
      return send(res, 404, { description: 'not found' });
    }

    // Not part of the contract: create a run, so there is one to start a Job for.
    const create = /^\/v1\/tickets\/([^/]+)\/runs$/.exec(url.pathname);
    if (req.method === 'POST' && create) {
      const found = ticket(decodeURIComponent(create[1]));
      if (!isText(body?.agent_type)) return send(res, 400, { description: 'agent_type is required' });
      if (isText(body.task)) found.task = body.task;
      // Also not part of the contract: repositories a person named, as forge's PATCH /v1/tickets/{id} would set them.
      if (Array.isArray(body.repositories)) found.repositories = body.repositories;
      // A UUID, as forge's run ids are: it also names the Job and the run's branch.
      const runId = randomUUID();
      found.runs.set(runId, { agent_type: body.agent_type, status: 'requested', output: null });
      return send(res, 201, { run_id: runId });
    }

    const match = /^\/v1\/tickets\/([^/]+)\/runs\/([^/]+)(\/instructions|\/events)?$/.exec(url.pathname);
    if (!match) return send(res, 404, { description: 'not found' });
    const ticketId = decodeURIComponent(match[1]);
    const runId = decodeURIComponent(match[2]);
    const found = ticket(ticketId);
    const run = found.runs.get(runId);
    if (!run) return send(res, 404, { description: 'no such run' });

    // What the agent did, every few seconds while it works. Forge keeps it for people to read; here it is only printed.
    if (req.method === 'POST' && match[3] === '/events') {
      for (const event of body?.events ?? []) console.log(`  ${event.seq} ${event.type}: ${event.text}`);
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && match[3] === '/instructions') {
      // A run that has ended has no instructions, so a pod that starts late does not repeat the work.
      if (ENDED.includes(run.status)) return send(res, 404, { description: `Run '${runId}' has ended` });
      if (!found.task) return send(res, 404, { description: 'the ticket has no task' });
      // Every run gets the same shape: who the agent is, what to do, and the ticket as it is now.
      return send(res, 200, {
        context: {
          ticket: {
            id: ticketId,
            repositories: found.repositories,
            ...(found.pull_requests.length > 0 && { pull_requests: found.pull_requests }),
            ...(found.artifacts.length > 0 && { artifacts: found.artifacts.map(summary) }),
          },
        },
        task: taskFor(run.agent_type, found),
        system_prompt: SYSTEM_PROMPTS[run.agent_type] ?? `# The ${run.agent_type} station`,
      });
    }

    if (req.method === 'PATCH' && !match[3]) {
      const problem = reportProblem(body);
      if (problem) return send(res, 400, { description: problem });
      // The run id is the idempotency key: a repeated report, or any report on a run that has
      // ended, is answered 200 and changes nothing. A run may end without running first.
      if (!ENDED.includes(run.status)) {
        if (ENDED.includes(body.status)) {
          // The run's artifacts go on the ticket, unless it has them. A ticket has room for
          // 20: a report that would pass that is refused whole.
          const result = isObject(body.result) ? body.result : {};
          const reported = (result.artifacts ?? []).map((a) => a.id);
          const added = [...new Set(reported)].filter((id) => !found.artifacts.includes(id));
          if (found.artifacts.length + added.length > MAX_ARTIFACTS) return send(res, 409, { description: `Ticket '${ticketId}' has ${MAX_ARTIFACTS} artifacts` });
          found.artifacts.push(...added);
          const succeeded = body.status === 'succeeded';
          // A succeeded plan run names the ticket's repositories, and a succeeded code run its pull requests.
          if (succeeded && run.agent_type === 'plan' && result.repositories) found.repositories = result.repositories;
          if (succeeded && run.agent_type === 'code' && result.pull_requests) found.pull_requests = result.pull_requests;
          // The stored document carries each artifact as attached: its id, type and name, never its content.
          run.output = reported.length ? { ...body, result: { ...result, artifacts: reported.map(summary) } } : body;
          console.log(`  ${run.agent_type} run ${runId}: ${body.status}${body.error ? ` (${body.error})` : ''}${added.length ? `, ${added.length} artifact(s) added to the ticket` : ''}`);
        }
        run.status = body.status;
      }
      // The answer is the run as it is stored.
      const output = run.output;
      return send(res, 200, {
        id: runId,
        ticket_id: ticketId,
        status: run.status,
        ...(output?.error && run.status !== 'succeeded' && { error: output.error }),
        ...(isObject(output?.result) && { result: output.result }),
      });
    }
    return send(res, 404, { description: 'not found' });
  });
}).listen(PORT, () => console.log(`forge stand-in listening on :${PORT}`));
