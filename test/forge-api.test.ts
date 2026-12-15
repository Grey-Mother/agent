// The report that ends a run, against a forge that answers the way the real one does.
// NOTE: node:test exists only under that name, so it keeps its prefix
import { forgeReportAnswer, forgeReportProblem, mockServer, sandbox } from './helpers.ts';
import type { OutputDocument, RunArtifact } from '../src/engine/types.ts';
import { cleanArtifacts, isSucceeded, withArtifacts } from '../src/engine/output.ts';
import type { MockServer, Recorded, Route } from './helpers.ts';
import type { Settings } from '../src/engine/settings.ts';
import { fetchPrompt, reportEnded } from '../src/engine/forge-api.ts';
import type { ForgeRun } from '../src/engine/forge-api.ts';
import assert from 'assert/strict';
import { test } from 'node:test';

const RUN_PATH = '/v1/tickets/FAC-12/runs/review-20261208-101500-a3f2';
const link = (n: number): RunArtifact => ({ type: 'link', name: `Review ${n}`, url: `https://github.com/acme/orders/pull/12#pullrequestreview-${n}` });

function document(result: unknown, status: OutputDocument['status'] = 'succeeded'): OutputDocument {
  return {
    version: 1,
    run_id: 'review-20261208-101500-a3f2',
    ticket_id: 'FAC-12',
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
async function report(sent: OutputDocument, route: Route): Promise<Reported> {
  const forge: MockServer = await mockServer(route);
  const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' }).settings();
  const [outcome]: PromiseSettledResult<ForgeRun | null>[] = await Promise.allSettled([reportEnded(settings, sent)]);

  await forge.close();

  if (outcome?.status === 'fulfilled') return { requests: forge.requests, recorded: outcome.value };

  return { requests: forge.requests, error: outcome?.reason };
}

function messageOf({ error }: Reported): string {
  const message: string = error instanceof Error ? error.message : '';

  return message;
}

test('forge: a report forge takes returns the run as forge recorded it', async () => {
  const sent = document({ reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], artifacts: [link(1)] });
  const { requests, recorded } = await report(sent, (request) => forgeReportAnswer(request));
  assert.deepEqual(recorded, { status: 'succeeded' });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [`PATCH ${RUN_PATH}`]);
  assert.equal(requests[0]?.headers['x-request-id'], 'review-20261208-101500-a3f2');

  // Forge changes nothing on a run it has already ended, and answers the run as it has it.
  const late = await report(sent, (request) => forgeReportAnswer(request, { status: 'failed', error: 'timeout' }));
  assert.deepEqual(late.recorded, { status: 'failed', error: 'timeout' });

  // A stand-in that answers with less than the run gives nothing to compare.
  const bare = await report(sent, () => ({ body: {} }));
  assert.equal(bare.recorded, null);
});

test('forge: when the ticket has no room for the run\'s artifacts, the report is sent again without them', async () => {
  const sent = document({ reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], artifacts: [link(1), link(2)] });
  // A ticket holds at most 20 artifacts. Forge refuses the whole report and leaves the run open.
  const { requests, recorded } = await report(sent, (request) =>
    request.body.result.artifacts ? { status: 409, body: { description: 'A ticket can have at most 20 artifacts' } } : forgeReportAnswer(request),
  );
  assert.deepEqual(recorded, { status: 'succeeded' });
  assert.equal(requests.length, 2);
  // The run's result is recorded. The links stay in the stored document, where forge saves nothing.
  assert.deepEqual(requests[1]?.body, { ...sent, result: { reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], unsaved_artifacts: [link(1), link(2)] } });
});

test('forge: a 409 on a report without artifacts is final', async () => {
  const refused: Route = () => ({ status: 409, body: { description: 'The ticket cannot take this report' } });
  const plain = await report(document({ plan_md: '## Goal' }), refused);
  assert.equal(messageOf(plain), `forge PATCH ${RUN_PATH} (status: succeeded) returned 409: {"description":"The ticket cannot take this report"}`);
  assert.equal(plain.requests.length, 1);

  // Forge answers 409 for a ticket whose state cannot take the report too. With artifacts it is tried once more, and then it is final.
  const withLinks = await report(document({ plan_md: '## Goal', artifacts: [link(1)] }), refused);
  assert.equal(messageOf(withLinks), `forge PATCH ${RUN_PATH} (status: succeeded) returned 409: {"description":"The ticket cannot take this report"}`);
  assert.equal(withLinks.requests.length, 2);
});

test('forge: a document forge refuses ends the run as failed, so the run does not stay open', async () => {
  // A field forge checks, in a shape it does not take: what an agent type of your own might send.
  const sent = document({ pull_requests: [{ repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12', title: 'not a field of the contract' }] });
  const refused = await report(sent, (request) => forgeReportAnswer(request));
  const why = 'forge refused the run\'s output document (400: {"description":"result.pull_requests is not in the shape forge checks"})';
  assert.equal(messageOf(refused), `${why}. The run is reported as failed; the document is in the pod log`);
  assert.deepEqual(refused.requests.map((r) => r.body.status), ['succeeded', 'failed']);
  // The second report leaves out what forge may have refused: the result, and the task.
  const { result: _refused, ...withoutResult } = sent;
  assert.deepEqual(refused.requests[1]?.body, { ...withoutResult, status: 'failed', error: why, task: '', summary: '' });
  assert.equal(forgeReportProblem(refused.requests[1]?.body), '');

  // A document over forge's 10 MB limit is handled the same way.
  const big = await report(document({ plan_md: 'x' }), (request) => (request.body.result ? { status: 413, body: { description: 'request entity too large' } } : forgeReportAnswer(request)));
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

test('artifacts: what forge would refuse is left out of the report', () => {
  // What an agent type written in JavaScript can hand over: a type forge does not have.
  const unknownType: RunArtifact[] = JSON.parse('[{ "type": "file", "name": "A type forge does not have", "url": "https://example.com/file" }]');
  const kept = cleanArtifacts([
    { type: 'plan', name: '  The plan,\nsecond line  ', url: 'https://docs.example.com/plan' },
    { type: 'data', name: 'Status codes', url: 's3://acme-data/status-codes.csv' },
    { type: 'link', name: 'The plan again', url: 'https://docs.example.com/plan' },
    { type: 'link', name: 'Not an address', url: 'javascript:alert(1)' },
    { type: 'link', name: 'Two lines', url: 'https://example.com/a\nb' },
    { type: 'link', name: 'Too long', url: `https://example.com/${'a'.repeat(512)}` },
    { type: 'link', name: '   ', url: 'https://example.com/unnamed' },
    // An address that carries a login would show it to everyone who sees the ticket.
    { type: 'link', name: 'With a login', url: 'https://user:secret@example.com/private' },
    { type: 'link', name: 'n'.repeat(400), url: 'https://example.com/long-name' },
    ...unknownType,
  ]);
  assert.deepEqual(kept, [
    { type: 'plan', name: 'The plan, second line', url: 'https://docs.example.com/plan' },
    { type: 'data', name: 'Status codes', url: 's3://acme-data/status-codes.csv' },
    { type: 'link', name: 'n'.repeat(300), url: 'https://example.com/long-name' },
  ]);
  // At most 20 in one report.
  const many = cleanArtifacts(Array.from({ length: 25 }, (_, i) => link(i)));
  assert.equal(many.length, 20);
  assert.equal(forgeReportProblem({ status: 'succeeded', result: { artifacts: [...kept, ...many].slice(0, 20) } }), '');

  // They go into the result. A result that is not an object carries none, and no list means no field.
  assert.deepEqual(withArtifacts({ plan_md: 'x' }, kept.slice(0, 1)), { plan_md: 'x', artifacts: kept.slice(0, 1) });
  assert.deepEqual(withArtifacts({ plan_md: 'x' }, []), { plan_md: 'x' });
  assert.equal(withArtifacts(null, kept), null);
});

test('forge: the /prompt answer must be a task alone or an output document with what the engine reads', async () => {
  const answers: Record<string, unknown> = {
    task: { task: 'Add an order status endpoint.' },
    document: document({ repos: [] }),
    partial: { status: 'succeeded', task: 'Add an order status endpoint.' },
    list: [{ task: 'Add an order status endpoint.' }],
  };
  const fetched: Record<string, string> = {};

  for (const [name, answer] of Object.entries(answers)) {
    const forge: MockServer = await mockServer((request) => (request.path === `${RUN_PATH}/prompt` ? { body: answer } : undefined));
    const settings: Settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' }).settings();
    const [outcome]: PromiseSettledResult<unknown>[] = await Promise.allSettled([fetchPrompt(settings)]);

    await forge.close();
    fetched[name] = outcome?.status === 'fulfilled' ? 'taken' : String(outcome?.reason?.message);
  }

  const refused: string = `forge GET ${RUN_PATH}/prompt did not return a task or an output document (status, run_id, agent_type and task)`;
  assert.deepEqual(fetched, { task: 'taken', document: 'taken', partial: refused, list: refused });
});
