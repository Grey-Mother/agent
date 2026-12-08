#!/usr/bin/env node
// A minimal State API server (api/state-api.openapi.yaml), for trying the contract out.
// It keeps everything in memory and knows one chain: plan -> code -> review.
// It is an example, not something to run a factory on.
//
//   node examples/state-api/server.mjs            # listens on :8080
//   PORT=9000 STATE_API_TOKEN=secret node examples/state-api/server.mjs
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
const TOKEN = process.env.STATE_API_TOKEN ?? '';
/** Which agent type's output a new run continues from. */
const PREVIOUS = { code: 'plan', review: 'code' };

/** ticket id -> { started: Map<run id, report>, finished: Map<run id, output document> } */
const tickets = new Map();
const ticket = (id) => tickets.get(id) ?? tickets.set(id, { started: new Map(), finished: new Map() }).get(id);

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const url = new URL(req.url, 'http://localhost');
    console.log(`${req.method} ${url.pathname}${url.search}`);
    if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'bad token' });

    const input = /^\/v1\/tickets\/([^/]+)\/input$/.exec(url.pathname);
    if (req.method === 'GET' && input) {
      const previous = PREVIOUS[url.searchParams.get('agent_type')];
      // The latest successful run of the previous agent type on this ticket.
      const documents = [...ticket(decodeURIComponent(input[1])).finished.values()];
      const found = documents.reverse().find((d) => d.agent_type === previous && d.status === 'succeeded');
      return found ? send(res, 200, found) : send(res, 404, { error: 'no previous output' });
    }

    const report = /^\/v1\/tickets\/([^/]+)\/runs\/([^/]+)\/(started|finished)$/.exec(url.pathname);
    if (req.method === 'POST' && report) {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'the body is not JSON' });
      }
      // The run id is the idempotency key: a repeated report replaces the earlier one.
      ticket(decodeURIComponent(report[1]))[report[3]].set(decodeURIComponent(report[2]), body);
      if (report[3] === 'finished') console.log(`  ${body.agent_type} run ${body.run_id}: ${body.status}${body.error ? ` (${body.error})` : ''}`);
      return send(res, 204);
    }
    return send(res, 404, { error: 'not found' });
  });
}).listen(PORT, () => console.log(`State API example listening on :${PORT}`));
