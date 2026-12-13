#!/usr/bin/env node
// A minimal stand-in for forge: the calls an agent run makes to it (api/forge-api.openapi.yaml),
// for trying the agent out without the real service.
// It keeps everything in memory and knows one chain: plan -> code -> review.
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

/** ticket id -> { task, artifacts, runs: Map<run id, { agent_type, status, output }> } */
const tickets = new Map();
const ticket = (id) => tickets.get(id) ?? tickets.set(id, { task: '', artifacts: [], runs: new Map() }).get(id);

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

    const match = /^\/v1\/tickets\/([^/]+)\/runs\/([^/]+)(\/input)?$/.exec(url.pathname);
    if (!match) return send(res, 404, { error: 'not found' });
    const found = ticket(decodeURIComponent(match[1]));
    const run = found.runs.get(decodeURIComponent(match[2]));
    if (!run) return send(res, 404, { error: 'no such run' });

    if (req.method === 'GET' && match[3]) {
      // A run that has ended has no input, so a pod that starts late does not repeat the work.
      if (ENDED.includes(run.status)) return send(res, 404, { error: 'the run has ended' });
      const previous = PREVIOUS[run.agent_type];
      // A run that starts from a task gets the ticket's task.
      if (!previous) return found.task ? send(res, 200, { task: found.task }) : send(res, 404, { error: 'the ticket has no task' });
      // Any other run gets the output of the latest succeeded run of the previous agent type.
      const outputs = [...found.runs.values()].filter((r) => r.agent_type === previous && r.status === 'succeeded');
      return outputs.length ? send(res, 200, outputs.at(-1).output) : send(res, 404, { error: 'no previous output' });
    }

    if (req.method === 'PATCH' && !match[3]) {
      if (body?.status !== 'running' && !ENDED.includes(body?.status)) return send(res, 400, { error: 'unknown status' });
      // The run id is the idempotency key: a repeated report, or any report on a run that has
      // ended, is answered 200 and changes nothing. A run may end without running first.
      if (!ENDED.includes(run.status)) {
        run.status = body.status;
        if (ENDED.includes(body.status)) {
          run.output = body;
          console.log(`  ${run.agent_type} run ${match[2]}: ${body.status}${body.error ? ` (${body.error})` : ''}`);
        }
      }
      return send(res, 200, { run_id: decodeURIComponent(match[2]), status: run.status });
    }
    return send(res, 404, { error: 'not found' });
  });
}).listen(PORT, () => console.log(`forge stand-in listening on :${PORT}`));
