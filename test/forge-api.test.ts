// The report that ends a run, against a forge that answers the way the real one does.
// NOTE: node:test exists only under that name, so it keeps its prefix
import { fetchArtifactContent, fetchInstructions, reportEnded, reportRunning, saveArtifacts } from '../src/engine/forge-api.ts';
import { forgeReportAnswer, forgeReportProblem, mockServer, sandbox } from './helpers.ts';
import type { ForgeRun, SavedArtifact, SavedArtifacts } from '../src/engine/forge-api.ts';
import type { OutputDocument, RunArtifact } from '../src/engine/types.ts';
import { isSucceeded, withArtifacts } from '../src/engine/output.ts';
import type { MockServer, Recorded, Route } from './helpers.ts';
import type { Settings } from '../src/engine/settings.ts';
import { forgeInstructions } from './helpers.ts';
import assert from 'assert/strict';
import { test } from 'node:test';

const RUN_PATH = '/v1/tickets/35c396a1-bff2-46c2-9354-3b5216996597/runs/9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
// NOTE: an artifact as a report names it: the id forge gave when the run saved it
const saved = (n: number): SavedArtifact => ({ id: `artifact-${n}` });

function document(result: unknown, status: OutputDocument['status'] = 'succeeded'): OutputDocument {
  return {
    version: 1,
    run_id: '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d',
    ticket_id: '35c396a1-bff2-46c2-9354-3b5216996597',
    agent_type: 'review',
    status,
    ...(!isSucceeded(status) && { error: 'it did not work' }),
    task: 'Add an order status endpoint.',
    summary: 'Reviewed.',
    result,
    started_at: '2026-12-08T10:15:00.000Z',
    finished_at: '2026-12-08T10:25:00.000Z',
  };
}

interface Reported {
  requests: Recorded[];
  recorded?: ForgeRun | null;
  error?: unknown;
}

// NOTE: sends `sent` as the report that ends the run to a forge that answers with `route`
async function report(sent: OutputDocument, route: Route, onlyScreenshots: boolean = false): Promise<Reported> {
  const forge: MockServer = await mockServer(route);
  const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
  const [outcome]: PromiseSettledResult<ForgeRun | null>[] = await Promise.allSettled([reportEnded(settings, sent, onlyScreenshots)]);

  await forge.close();

  if (outcome?.status === 'fulfilled') return { requests: forge.requests, recorded: outcome.value };

  return { requests: forge.requests, error: outcome?.reason };
}

function messageOf({ error }: Reported): string {
  const message: string = error instanceof Error ? error.message : '';

  return message;
}

test('forge: a report forge takes returns the run as forge recorded it', async () => {
  const sent = document({ reviews: [{ repository: 'acme/orders', number: 12, verdict: 'approve' }], artifacts: [saved(1)] });
  const { requests, recorded } = await report(sent, (request) => forgeReportAnswer(request));
  assert.deepEqual(recorded, { status: 'succeeded' });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [`PATCH ${RUN_PATH}`]);
  assert.equal(requests[0]?.headers['x-request-id'], '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d');

  // Forge changes nothing on a run it has already ended, and answers the run as it has it.
  const late = await report(sent, (request) => forgeReportAnswer(request, { status: 'failed', error: 'timeout' }));
  assert.deepEqual(late.recorded, { status: 'failed', error: 'timeout' });

  // A stand-in that answers with less than the run gives nothing to compare.
  const bare = await report(sent, () => ({ body: {} }));
  assert.equal(bare.recorded, null);
});

test('forge: when the ticket has no room for the run\'s artifacts, the report is sent again without them, and not as a success', async () => {
  const sent = document({ reviews: [{ repository: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], artifacts: [saved(1), saved(2)] });
  // A ticket holds at most 50 artifacts. Forge refuses the whole report and leaves the run open.
  const { requests, recorded } = await report(sent, (request) =>
    request.body.result.artifacts ? { status: 409, body: { description: 'Ticket has 50 artifacts' } } : forgeReportAnswer(request),
  );
  const why = 'forge did not attach the run\'s 2 artifact(s) to the ticket (409: {"description":"Ticket has 50 artifacts"})';
  // What the run made is saved in forge but not on the ticket, where the next run looks for it: the work is not delivered.
  assert.deepEqual(recorded, { status: 'incomplete', error: why });
  assert.equal(requests.length, 2);
  // The rest of the result is recorded, and the ids stay in the stored document, where forge reads nothing.
  assert.deepEqual(requests[1]?.body, {
    ...sent,
    status: 'incomplete',
    error: why,
    result: { reviews: [{ repository: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], unsaved_artifacts: [saved(1), saved(2)] },
  });
});

test('forge: when only screenshots have no room, the report is sent again without them and the run keeps its success', async () => {
  const summary: Record<string, unknown> = { taken: 3, saved: 2, reason: 'phone: timed out' };
  const sent: OutputDocument = document({ branch: 'agent/x', pull_requests: [], screenshots: summary, artifacts: [saved(1), saved(2)] });
  const full: Route = (request) => (request.body.result.artifacts ? { status: 409, body: { description: 'Ticket has 50 artifacts' } } : forgeReportAnswer(request));
  const { requests, recorded }: Reported = await report(sent, full, true);

  const reason: string = 'phone: timed out; forge did not attach the run\'s 2 artifact(s) to the ticket (409: {"description":"Ticket has 50 artifacts"})';
  assert.deepEqual(recorded, { status: 'succeeded' });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]?.body, {
    ...sent,
    result: { branch: 'agent/x', pull_requests: [], screenshots: { taken: 3, saved: 0, reason }, unsaved_artifacts: [saved(1), saved(2)] },
  });
});

test('forge: a 409 on a report without artifacts is final', async () => {
  const refused: Route = () => ({ status: 409, body: { description: 'The ticket cannot take this report' } });
  const plain = await report(document({ title: 'Order status' }), refused);
  assert.equal(messageOf(plain), `forge PATCH ${RUN_PATH} (status: succeeded) returned 409: {"description":"The ticket cannot take this report"}`);
  assert.equal(plain.requests.length, 1);

  // Forge answers 409 for a ticket whose state cannot take the report too. With artifacts it is tried once more, and then it is final.
  const withLinks = await report(document({ title: 'Order status', artifacts: [saved(1)] }), refused);
  assert.equal(messageOf(withLinks), `forge PATCH ${RUN_PATH} (status: succeeded) returned 409: {"description":"The ticket cannot take this report"}`);
  assert.equal(withLinks.requests.length, 2);
});

test('forge: a document forge refuses ends the run as failed, so the run does not stay open', async () => {
  // A field forge checks, in a shape it does not take: what an agent type of your own might send.
  const sent = document({ pull_requests: [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12', title: 'not a field of the contract' }] });
  const refused = await report(sent, (request) => forgeReportAnswer(request));
  const why = 'forge refused the run\'s output document (400: {"description":"result.pull_requests is not in the shape forge checks"})';
  assert.equal(messageOf(refused), `${why}. The run is reported as failed; the document is in the pod log`);
  assert.deepEqual(refused.requests.map((r) => r.body.status), ['succeeded', 'failed']);
  // The second report leaves out what forge may have refused: the result, and the task.
  const { result: _refused, ...withoutResult } = sent;
  assert.deepEqual(refused.requests[1]?.body, { ...withoutResult, status: 'failed', error: why, task: '', summary: '' });
  assert.equal(forgeReportProblem(refused.requests[1]?.body), '');

  // A document over forge's 10 MB limit is handled the same way.
  const big = await report(document({ title: 'x' }), (request) => (request.body.result ? { status: 413, body: { description: 'request entity too large' } } : forgeReportAnswer(request)));
  assert.equal(messageOf(big), 'forge refused the run\'s output document (413: {"description":"request entity too large"}). The run is reported as failed; the document is in the pod log');
  assert.deepEqual(big.requests.map((r) => r.body.status), ['succeeded', 'failed']);
});

test('forge: a run that did not succeed keeps its status and its own reason when its document is refused', async () => {
  // Forge retries an incomplete run and a failed one differently, so the status is not changed.
  const sent = document({ risk: { level: 'high' } }, 'incomplete');
  const refused = await report(sent, (request) => forgeReportAnswer(request));
  const why = 'forge refused the run\'s output document (400: {"description":"result.risk is not in the shape forge checks"})';
  assert.equal(messageOf(refused), `${why}. The run is reported as incomplete; the document is in the pod log`);
  assert.deepEqual(refused.requests.map((r) => r.body.status), ['incomplete', 'incomplete']);
  assert.equal(refused.requests[1]?.body.error, `it did not work; ${why}`);
});

test('artifacts: the run saves each in forge with its content, and the report names them by id', async () => {
  const made: RunArtifact[] = [
    { type: 'plan', name: 'Order status', content: '## Goal\nAdd it.\n' },
    { type: 'link', name: 'The dashboard', content: 'https://grafana.example.com/d/orders' },
  ];
  const forge: MockServer = await mockServer((request) => (request.method === 'POST' && request.path === '/v1/artifacts' ? { status: 201, body: { id: `id-of-${request.body.type}`, ...request.body } } : undefined));
  const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
  const { saved, error }: SavedArtifacts = await saveArtifacts(settings, made);

  await forge.close();

  // In the order the agent type listed them, and nothing but the id: forge's report takes no other field.
  assert.deepEqual([saved, error], [[{ id: 'id-of-plan' }, { id: 'id-of-link' }], '']);
  assert.deepEqual(forge.requests.map((r) => r.body), made);
  assert.deepEqual(forge.requests.map((r) => [r.headers['x-request-id'], r.headers['x-user-id']]), [['9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d', '*'], ['9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d', '*']]);
  assert.equal(forgeReportProblem({ status: 'succeeded', result: { artifacts: saved } }), '');

  // They go into the result. A result that is not an object carries none, and no list means no field.
  assert.deepEqual(withArtifacts({ title: 'x' }, saved), { title: 'x', artifacts: saved });
  assert.deepEqual(withArtifacts({ title: 'x' }, []), { title: 'x' });
  assert.equal(withArtifacts(null, saved), null);
});

test('artifacts: when forge does not save one, the ones saved before it are kept and the rest are not sent', async () => {
  const made: RunArtifact[] = [
    { type: 'plan', name: 'Order status', content: '## Goal' },
    { type: 'data', name: 'Too large', content: 'x' },
    { type: 'link', name: 'Never sent', content: 'https://example.com' },
  ];
  const forge: MockServer = await mockServer((request) => (request.body.type === 'plan' ? { status: 201, body: { id: 'id-of-plan' } } : { status: 400, body: { description: 'content is too long' } }));
  const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
  const { saved, error }: SavedArtifacts = await saveArtifacts(settings, made);

  await forge.close();

  // The report still names what forge has, so it is attached to the ticket and not left behind.
  assert.deepEqual(saved, [{ id: 'id-of-plan' }]);
  assert.equal(error, 'forge did not save the artifact "Too large": POST /v1/artifacts returned 400: {"description":"content is too long"}');
  assert.deepEqual(forge.requests.map((r) => r.body.name), ['Order status', 'Too large']);
});

test('artifacts: content over forge\'s 1 MB is refused when it is read', async () => {
  const forge: MockServer = await mockServer(() => ({ body: { id: 'a1', type: 'data', name: 'Big', content: 'x'.repeat(1048577) } }));
  const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
  const [outcome]: PromiseSettledResult<string>[] = await Promise.allSettled([fetchArtifactContent(settings, 'a1')]);

  await forge.close();

  assert.equal(outcome?.status === 'rejected' && outcome.reason.message, 'forge GET /v1/artifacts/a1 returned 1048577 characters; an artifact\'s content is at most 1048576');
});

test('forge: the running report starts the work only when forge has the run as running', async () => {
  const answers: Record<string, Route> = {
    running: (request) => forgeReportAnswer(request),
    // A run forge already ended: it answers 200, changes nothing, and returns the run as it has it.
    cancelled: (request) => forgeReportAnswer(request, { status: 'failed', error: 'cancelled' }),
    timedOut: (request) => forgeReportAnswer(request, { status: 'failed', error: 'timeout' }),
    // A stand-in for forge that answers without the run is trusted.
    bare: () => ({ body: {} }),
  };
  const started: Record<string, string> = {};

  for (const [name, route] of Object.entries(answers)) {
    const forge: MockServer = await mockServer(route);
    const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
    const [outcome]: PromiseSettledResult<void>[] = await Promise.allSettled([reportRunning(settings)]);

    await forge.close();
    started[name] = outcome?.status === 'fulfilled' ? 'starts' : String(outcome?.reason?.message);
  }

  assert.deepEqual(started, {
    running: 'starts',
    cancelled: 'forge has the run as failed (cancelled), not as running: the work does not start',
    timedOut: 'forge has the run as failed (timeout), not as running: the work does not start',
    bare: 'starts',
  });
});

test('forge: the instructions must have a task and the ticket, in the shape the engine reads', async () => {
  const ticketWith = (ticket: Record<string, unknown>): unknown => forgeInstructions('Add an order status endpoint.', ticket);
  const answers: Record<string, unknown> = {
    plain: ticketWith({}),
    full: forgeInstructions('Add it.', { repositories: ['acme/orders'], pull_requests: [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12', merged: '2026-12-17T11:00:00.000Z' }], artifacts: [{ id: '9c2f4b1e-7a3d-4c58-b6e0-1f5a8d3c2b47', type: 'plan', name: 'Plan' }] }, { model: 'claude-opus-5-5' }),
    taskOnly: { task: 'Add an order status endpoint.' },
    noRepositories: ticketWith({ repositories: undefined }),
    badPullRequest: ticketWith({ pull_requests: [{ repo: 'acme/orders', number: 12, url: 'x' }] }),
    badArtifact: ticketWith({ artifacts: [{ type: 'plan', name: 'Plan' }] }),
    // An id becomes part of a path, and a model's name reaches the log: neither may be more than one plain word.
    pathInId: ticketWith({ artifacts: [{ id: '../tickets', type: 'plan', name: 'Plan' }] }),
    linesInModel: forgeInstructions('Add it.', {}, { model: 'claude-opus-5-5\n[agent] done' }),
    list: [ticketWith({})],
  };
  const fetched: Record<string, string> = {};

  for (const [name, answer] of Object.entries(answers)) {
    const forge: MockServer = await mockServer((request) => (request.path === `${RUN_PATH}/instructions` ? { body: answer } : undefined));
    const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' }).settings();
    const [outcome]: PromiseSettledResult<unknown>[] = await Promise.allSettled([fetchInstructions(settings)]);

    await forge.close();
    fetched[name] = outcome?.status === 'fulfilled' ? 'taken' : String(outcome?.reason?.message);
  }

  const refused: string = `forge GET ${RUN_PATH}/instructions did not return instructions the engine can read: it needs a task and a context with the ticket's repositories`;
  assert.deepEqual(fetched, { plain: 'taken', full: 'taken', taskOnly: refused, noRepositories: refused, badPullRequest: refused, badArtifact: refused, pathInId: refused, linesInModel: refused, list: refused });
});
