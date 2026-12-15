#!/usr/bin/env node
// A minimal stand-in for forge: the calls an agent run makes to it (api/forge-api.openapi.yaml),
// for trying the agent out without the real service.
// It keeps everything in memory and knows one chain: plan -> code -> review.
// It checks a report's result the way forge does, and puts a run's artifacts on the ticket.
// It does not do what forge does with a result afterwards (gates, merging, retries).
// It is an example, not something to run a factory on: that is what forge itself is for.
//
//   node examples/forge-api/server.mjs            # listens on :8080
//   PORT=9000 node examples/forge-api/server.mjs
//
// A run reports on a run the server already knows. How runs come to exist is the server's own
// business and not part of the contract; this example has one extra call for it:
//
//   curl -X POST localhost:8080/v1/tickets/FAC-12/runs -H 'Content-Type: application/json' \
//     -d '{"agent_type": "plan", "task": "Add GET /orders/:id/status."}'
//   -> {"run_id": "plan-1"}    start the Job with: --ticket FAC-12 --run-id plan-1
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
/** Which agent type's output a new run continues from. */
const PREVIOUS = { code: 'plan', review: 'code' };
const ENDED = ['succeeded', 'incomplete', 'failed'];

/** A ticket holds at most this many artifacts. */
const MAX_ARTIFACTS = 20;

/** ticket id -> { task, artifacts, runs: Map<run id, { agent_type, status, output }> } */
const tickets = new Map();
const ticket = (id) => tickets.get(id) ?? tickets.set(id, { task: '', artifacts: [], runs: new Map() }).get(id);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value) => Number.isInteger(value) && value >= 1;
/** A closed object: every field passes its check, and there is no other field. */
const closed = (item, fields) => isObject(item) && Object.keys(item).every((key) => key in fields) && Object.entries(fields).every(([key, check]) => check(item[key]));
const ARTIFACT = {
  type: (v) => ['plan', 'design', 'data', 'link'].includes(v),
  name: (v) => typeof v === 'string' && v.length >= 1 && v.length <= 300,
  url: (v) => typeof v === 'string' && v.length <= 512 && /^(https|http|s3):\/\//.test(v),
};
const REVIEW = { repo: (v) => typeof v === 'string', number: isId, verdict: (v) => ['approve', 'request_changes', 'comment'].includes(v) };
const PULL_REQUEST = { repo: (v) => typeof v === 'string', number: isId, url: (v) => typeof v === 'string' && /^https:\/\//.test(v) };
const RISK = { level: (v) => ['R0', 'R1', 'R2', 'R3'].includes(v), reason: (v) => typeof v === 'string' };

/**
 * Why a run report is refused with 400, or '' when it is taken. Forge checks four fields of
 * `result`, each with a closed shape, and nothing else of the document.
 */
function reportProblem(body) {
  if (body?.status !== 'running' && !ENDED.includes(body?.status)) return 'unknown status';
  if (body.error !== undefined && (typeof body.error !== 'string' || !body.error)) return 'error must be a string of at least 1 character';
  const { result } = body;
  if (!isObject(result)) return '';
  if (body.status === 'running' && result.artifacts !== undefined) return 'a running report cannot have result.artifacts';
  const list = (name, fields, max = Infinity) =>
    result[name] === undefined || (Array.isArray(result[name]) && result[name].length <= max && result[name].every((item) => closed(item, fields)));
  if (!list('artifacts', ARTIFACT, MAX_ARTIFACTS)) return `result.artifacts: at most ${MAX_ARTIFACTS} items, each exactly { type, name, url }`;
  if (!list('reviews', REVIEW)) return 'result.reviews: each item exactly { repo, number, verdict }';
  if (!list('pull_requests', PULL_REQUEST)) return 'result.pull_requests: each item exactly { repo, number, url }';
  if (result.risk !== undefined && !closed(result.risk, RISK)) return 'result.risk: exactly { level, reason }';
  return '';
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
        return send(res, 400, { error: 'the body is not JSON' });
      }
    }

    // Not part of the contract: create a run, so there is one to start a Job for.
    const create = /^\/v1\/tickets\/([^/]+)\/runs$/.exec(url.pathname);
    if (req.method === 'POST' && create) {
      const found = ticket(decodeURIComponent(create[1]));
      if (typeof body?.agent_type !== 'string') return send(res, 400, { error: 'agent_type is required' });
      if (typeof body.task === 'string') found.task = body.task;
      // Also not part of the contract: the artifacts of the ticket, as [{ type, name, url }].
      if (Array.isArray(body.artifacts)) found.artifacts = body.artifacts.map((a, i) => ({ id: `artifact-${i + 1}`, ...a }));
      const runId = `${body.agent_type}-${found.runs.size + 1}`;
      found.runs.set(runId, { agent_type: body.agent_type, status: 'requested', output: null });
      return send(res, 201, { run_id: runId });
    }

    // The ticket, for its artifacts. Forge wants to know who asks.
    const whole = /^\/v1\/tickets\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && whole) {
      if (!req.headers['x-request-id'] || !req.headers['x-user-id']) return send(res, 400, { error: 'X-Request-Id and X-User-Id are required' });
      const id = decodeURIComponent(whole[1]);
      return tickets.has(id) ? send(res, 200, { id, artifacts: tickets.get(id).artifacts }) : send(res, 404, { error: 'no such ticket' });
    }

    const match = /^\/v1\/tickets\/([^/]+)\/runs\/([^/]+)(\/prompt)?$/.exec(url.pathname);
    if (!match) return send(res, 404, { error: 'not found' });
    if (!req.headers['x-request-id']) return send(res, 400, { error: 'X-Request-Id is required' });
    const found = ticket(decodeURIComponent(match[1]));
    const run = found.runs.get(decodeURIComponent(match[2]));
    if (!run) return send(res, 404, { error: 'no such run' });

    if (req.method === 'GET' && match[3]) {
      // A run that has ended has no prompt, so a pod that starts late does not repeat the work.
      if (ENDED.includes(run.status)) return send(res, 404, { error: 'the run has ended' });
      const previous = PREVIOUS[run.agent_type];
      // A run that starts from a task gets the ticket's task.
      if (!previous) return found.task ? send(res, 200, { task: found.task }) : send(res, 404, { error: 'the ticket has no task' });
      // Any other run gets the output of the latest succeeded run of the previous agent type.
      const outputs = [...found.runs.values()].filter((r) => r.agent_type === previous && r.status === 'succeeded');
      return outputs.length ? send(res, 200, outputs.at(-1).output) : send(res, 404, { error: 'no previous output' });
    }

    if (req.method === 'PATCH' && !match[3]) {
      const problem = reportProblem(body);
      if (problem) return send(res, 400, { error: problem });
      // The run id is the idempotency key: a repeated report, or any report on a run that has
      // ended, is answered 200 and changes nothing. A run may end without running first.
      if (!ENDED.includes(run.status)) {
        if (ENDED.includes(body.status)) {
          // The run's artifacts go on the ticket. An address the ticket has is reused, and a
          // ticket has room for 20: a report that would pass that is refused whole.
          const reported = isObject(body.result) && Array.isArray(body.result.artifacts) ? body.result.artifacts : [];
          const added = reported.filter((a, i) => !found.artifacts.some((b) => b.url === a.url) && reported.findIndex((b) => b.url === a.url) === i);
          if (found.artifacts.length + added.length > MAX_ARTIFACTS) return send(res, 409, { error: `a ticket has at most ${MAX_ARTIFACTS} artifacts` });
          for (const a of added) found.artifacts.push({ id: `artifact-${found.artifacts.length + 1}`, ...a });
          const saved = reported.map((a) => found.artifacts.find((b) => b.url === a.url));
          // The stored document carries each artifact as saved, with its id.
          run.output = reported.length ? { ...body, result: { ...body.result, artifacts: saved } } : body;
          console.log(`  ${run.agent_type} run ${match[2]}: ${body.status}${body.error ? ` (${body.error})` : ''}${added.length ? `, ${added.length} artifact(s) added to the ticket` : ''}`);
        }
        run.status = body.status;
      }
      // The answer is the run as it is stored.
      const output = run.output;
      return send(res, 200, {
        id: decodeURIComponent(match[2]),
        ticket_id: decodeURIComponent(match[1]),
        status: run.status,
        ...(output?.error && run.status !== 'succeeded' && { error: output.error }),
        ...(isObject(output?.result) && { result: output.result }),
      });
    }
    return send(res, 404, { error: 'not found' });
  });
}).listen(PORT, () => console.log(`forge stand-in listening on :${PORT}`));
