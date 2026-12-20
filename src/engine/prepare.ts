// Container 1 (init): prepare the run. The only container that holds the GitHub App key.
//   1. load what the run starts from: its task, its system prompt, its model, and the ticket it
//      works on (repositories, pull requests, artifacts). With forge that is the run's
//      instructions; without it, the run's input ConfigMap
//   2. copy the organization context docs into the workspace
//   3. run the agent type's own preparation: mint the short-lived tokens it needs, clone repositories
// It exits before the agent container starts, so the App key is gone before any model runs.
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadSpecificAgent } from './agent-type.ts';
import { git } from './exec.ts';
import { appLogin, mintToken, revokeToken } from './github-app.ts';
import { catalogMarkdown, githubGet, listInstallationRepos } from './github.ts';
import { errorMessage, fail, log } from './log.ts';
import { isRecord, isSucceeded, parseOutputDocument, printOutputDocument, readRepos } from './output.ts';
import { MODEL_FILE, SYSTEM_PROMPT_FILE, TASK_FILE, TICKET_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import { checkForge, fetchArtifactContent, fetchInstructions, forgeEnabled, isTicketPullRequest, reportEnded } from './forge-api.ts';
import type { ArtifactReference, RunInstructions } from './forge-api.ts';
import { writeTicketArtifacts } from './ticket-artifacts.ts';
import type { ArtifactContent } from './ticket-artifacts.ts';
import type { CloneRequest, OutputDocument, PrepareContext, RepoRecord, RunTicket, TicketPullRequest } from './types.ts';

// NOTE: what a run starts from, whether forge or the run's input ConfigMap gave it
interface RunStart {
  task: string;
  // NOTE: empty when the source gives none: the run then keeps the agent type's own
  systemPrompt: string;
  // NOTE: empty when the source names none: the run then keeps the model of its deployment
  model: string;
  ticket: Omit<RunTicket, 'artifacts'>;
  artifacts: ArtifactContent[];
}

const REPO_DIR = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function readTrimmed(file: string): string {
  return readFileSync(file, 'utf8').trim();
}

async function readArtifact(settings: Settings, { id, type, name }: ArtifactReference): Promise<ArtifactContent> {
  const content: string = await fetchArtifactContent(settings, id);
  const artifact: ArtifactContent = { type, name, content };

  return artifact;
}

// NOTE: forge decides everything a run starts from: the task, who the agent is, the model, and the ticket
async function startFromForge(settings: Settings): Promise<RunStart> {
  const instructions: RunInstructions = await fetchInstructions(settings);
  const { task, model = '', system_prompt: systemPrompt = '' }: RunInstructions = instructions;
  const { repositories, pull_requests: pullRequests = [], artifacts: listed = [] } = instructions.context.ticket;
  const artifacts: ArtifactContent[] = [];

  // NOTE: one at a time, in the ticket's order: at most 20, each up to 1 MB
  for (const reference of listed) {
    const artifact: ArtifactContent = await readArtifact(settings, reference);

    artifacts.push(artifact);
  }

  const start: RunStart = { task, systemPrompt, model, ticket: { repositories, pull_requests: pullRequests }, artifacts };

  return start;
}

function isText(value: unknown): value is string {
  const text: boolean = typeof value === 'string';

  return text;
}

function isArtifactContent(value: unknown): value is ArtifactContent {
  const artifact: boolean = isRecord(value) && isText(value.content);

  return artifact;
}

function listIn(result: Record<string, unknown>, name: string): unknown[] {
  const value: unknown = result[name];
  const list: unknown[] = Array.isArray(value) ? value : [];

  return list;
}

// NOTE: the shape only; which repositories get a token is each agent type's check
function repositoriesIn(result: Record<string, unknown>, name: string): string[] {
  const list: unknown[] = listIn(result, name);

  if (!list.every(isText)) return fail(`the input (input.json) is not usable: result.${name} is not a list of owner/name`);

  return list;
}

function pullRequestsIn(result: Record<string, unknown>): TicketPullRequest[] {
  const list: unknown[] = listIn(result, 'pull_requests');

  if (!list.every(isTicketPullRequest)) return fail('the input (input.json) is not usable: each of result.pull_requests needs a repository, a number and a url');

  return list;
}

function basesIn(result: Record<string, unknown>): Record<string, string> {
  const bases: unknown = result.bases ?? {};

  if (!isRecord(bases) || !Object.values(bases).every(isText)) return fail('the input (input.json) is not usable: result.bases is not a map of owner/name to a branch');

  const checked: Record<string, string> = Object.fromEntries(Object.entries(bases).filter((entry): entry is [string, string] => isText(entry[1])));

  return checked;
}

/**
 * Without forge, the previous run's output document stands in for the ticket: a plan run's
 * repositories and plan, a code run's pull requests. What a run made (result.artifacts, with
 * content) reaches the next one as the ticket's artifacts would.
 */
function ticketOf(document: OutputDocument): Pick<RunStart, 'ticket' | 'artifacts'> {
  const result: Record<string, unknown> = isRecord(document.result) ? document.result : {};
  const ticket: RunStart['ticket'] = {
    repositories: repositoriesIn(result, 'repositories'),
    pull_requests: pullRequestsIn(result),
    bases: basesIn(result),
    reference_repositories: repositoriesIn(result, 'reference_repositories'),
  };
  const artifacts: ArtifactContent[] = listIn(result, 'artifacts').filter(isArtifactContent);
  const stood: Pick<RunStart, 'ticket' | 'artifacts'> = { ticket, artifacts };

  return stood;
}

// NOTE: a run started by hand: its input ConfigMap may hold the previous run's output as input.json
function startFromInput(settings: Settings): RunStart {
  const file: string = join(settings.runInputDir, 'input.json');
  const empty: RunStart = { task: '', systemPrompt: '', model: '', ticket: { repositories: [], pull_requests: [] }, artifacts: [] };

  if (!existsSync(file)) return empty;

  const document: OutputDocument = parseOutputDocument(readFileSync(file, 'utf8'), 'the input (input.json)');

  if (!isSucceeded(document.status)) {
    fail(`the previous run did not succeed (run ${document.run_id}, status: ${document.status}); refusing to continue from it`);
  }

  log(`input: output of a previous '${document.agent_type}' run (${document.run_id})`);

  const start: RunStart = { ...empty, task: document.task, ...ticketOf(document) };

  return start;
}

// NOTE: a failure here must not fail the run: the token expires within the hour anyway, and the log says so
async function revoke(settings: Settings, token: string): Promise<void> {
  try {
    await revokeToken(settings.githubApiUrl, token);
  } catch (err) {
    const why: string = err instanceof Error ? err.message : String(err);

    log(`WARNING: could not revoke a temporary GitHub token; it expires within the hour: ${why}`);
  }
}

function createContext(settings: Settings, owner: string, task: string, ticket: RunTicket): PrepareContext {
  const appFile = (name: string): string => join(settings.githubAppDir, name);
  const tokenDir = dirname(settings.githubTokenFile);

  const cloneRepo = async (request: CloneRequest): Promise<RepoRecord> => {
    const dir = request.repo.split('/').pop() ?? '';
    if (!REPO_DIR.test(dir) || dir === '.git') fail(`cannot clone ${request.repo}: unusable repository name`);
    const target = join(settings.workspace, dir);
    if (existsSync(target)) fail(`two repositories would both be cloned into ${target}`);
    log(`cloning ${request.repo} (${request.access})${request.base ? ` from ${request.base}` : ''}`);
    const auth = { tokenFile: request.tokenFile, host: settings.githubHost };
    await git(
      ['clone', '--quiet', '--depth', '50', ...(request.base ? ['--branch', request.base] : []), `${settings.gitBaseUrl}/${request.repo}.git`, target],
      auth,
    );
    const base = request.base ?? (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target }));
    const baseSha = await git(['rev-parse', 'HEAD'], { cwd: target });
    // --depth made the clone single-branch; let fetch and push track any branch.
    await git(['remote', 'set-branches', 'origin', '*'], { cwd: target });
    if (request.createBranch ?? request.access === 'write') await git(['checkout', '--quiet', '-b', settings.branch], { cwd: target });
    const record: RepoRecord = { repo: request.repo, dir, access: request.access, base, baseSha };
    writeFileSync(join(settings.metaDir, 'repos.json'), JSON.stringify([...readRepos(settings.metaDir), record], null, 2));
    return record;
  };

  return {
    settings,
    owner,
    task,
    ticket,
    log,
    fail,
    async appLogin() {
      if (!existsSync(appFile('private-key.pem'))) fail(`GitHub App key not found in ${settings.githubAppDir} (the github-app Secret)`);
      try {
        return await appLogin(settings.githubApiUrl, readTrimmed(appFile('app-id')), readFileSync(appFile('private-key.pem'), 'utf8'));
      } catch (err) {
        return fail(`could not read the GitHub App's login: ${(err as Error).message}`);
      }
    },
    async mintToken(permissions, repos) {
      if (!existsSync(appFile('private-key.pem'))) fail(`GitHub App key not found in ${settings.githubAppDir} (the github-app Secret)`);
      try {
        const minted = await mintToken({
          apiUrl: settings.githubApiUrl,
          owner,
          repos,
          appId: readTrimmed(appFile('app-id')),
          privateKey: readFileSync(appFile('private-key.pem'), 'utf8'),
          permissions,
        });
        return minted.token;
      } catch (err) {
        return fail(`could not mint a GitHub token: ${(err as Error).message}`);
      }
    },
    async writeRunToken(token) {
      mkdirSync(tokenDir, { recursive: true });
      writeFileSync(settings.githubTokenFile, token, { mode: 0o440 });
      return settings.githubTokenFile;
    },
    async withTempToken(token, use) {
      // Next to the run's token, so it stays on the memory-backed volume and never touches disk.
      mkdirSync(tokenDir, { recursive: true });
      const file = join(tokenDir, `.tmp-${randomBytes(6).toString('hex')}`);
      writeFileSync(file, token, { mode: 0o400 });
      try {
        return await use(file);
      } finally {
        rmSync(file, { force: true });
        await revoke(settings, token);
      }
    },
    cloneRepo,
    git: (args, options) => git(args, { cwd: options.cwd, tokenFile: options.tokenFile, host: settings.githubHost }),
    async writeRepoCatalog(tokenFile) {
      const entries = await listInstallationRepos(settings.githubApiUrl, tokenFile);
      writeFileSync(join(settings.contextDir, 'repos.json'), JSON.stringify(entries, null, 2));
      writeFileSync(join(settings.contextDir, 'REPOS.md'), catalogMarkdown(owner, entries));
      log(`repo catalog: ${entries.length} repositories`);
      return entries;
    },
    github: (tokenFile, path) => githubGet(settings.githubApiUrl, tokenFile, path),
    writeInputFile(name, content) {
      writeFileSync(join(settings.agentInputDir, name), content);
    },
    writeMeta(name, content) {
      writeFileSync(join(settings.metaDir, name), content);
    },
  };
}

async function prepareRun(settings: Settings): Promise<void> {
  checkForge(settings);
  const agent = await loadSpecificAgent(settings);
  log(`agent type: ${settings.agentType}   run: ${settings.runId}${settings.ticketId ? `   ticket: ${settings.ticketId}` : ''}`);

  for (const dir of [settings.contextDir, settings.agentInputDir, settings.agentOutputDir, settings.metaDir, dirname(settings.githubTokenFile)]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(settings.metaDir, 'repos.json'), '[]');
  const ownerFile = join(settings.githubAppDir, 'org');
  const owner = existsSync(ownerFile) ? readTrimmed(ownerFile) : '';
  writeFileSync(join(settings.metaDir, 'owner'), owner);

  // 1. What the run starts from. Forge is asked before any token is minted: it has no
  // instructions for a run that has ended, so a pod that starts late stops here.
  const start: RunStart = forgeEnabled(settings) ? await startFromForge(settings) : startFromInput(settings);
  const taskFile = join(settings.runInputDir, 'task');
  const given = existsSync(taskFile) ? readFileSync(taskFile, 'utf8') : '';
  // A task given with the request (the run's input ConfigMap) wins over the one that came with the input.
  const task = given.trim() ? given : start.task;
  writeFileSync(join(settings.metaDir, TASK_FILE), task);

  // NOTE: forge's system prompt replaces the agent type's own and the ConfigMap's; without one the run keeps those
  if (start.systemPrompt.trim()) {
    writeFileSync(join(settings.metaDir, SYSTEM_PROMPT_FILE), start.systemPrompt);
    log(`system prompt: from forge's instructions (${start.systemPrompt.length} characters)`);
  }
  if (start.model) {
    writeFileSync(join(settings.metaDir, MODEL_FILE), start.model);
    log(`model: ${start.model}, from forge's instructions`);
  }

  const ticket: RunTicket = { ...start.ticket, artifacts: writeTicketArtifacts(settings, start.artifacts) };
  writeFileSync(join(settings.metaDir, TICKET_FILE), JSON.stringify(ticket, null, 2));
  log(`ticket: ${ticket.repositories.length} repositories, ${ticket.pull_requests.length} pull request(s), ${ticket.artifacts.length} artifact(s)`);

  // 2. Organization context docs.
  let docs = 0;
  if (existsSync(settings.contextSrcDir)) {
    for (const file of readdirSync(settings.contextSrcDir)) {
      if (!file.endsWith('.md')) continue;
      cpSync(join(settings.contextSrcDir, file), join(settings.contextDir, file), { dereference: true });
      docs++;
    }
  }
  log(`organization context: ${docs} doc(s)`);

  // 3. What this agent type needs.
  await agent.prepare(createContext(settings, owner, task, ticket));

  if (existsSync(settings.githubTokenFile)) chmodSync(settings.githubTokenFile, 0o440);
  else log('note: this agent type has no GitHub token');
  log(`prepared: ${readRepos(settings.metaDir).length} repo(s) cloned`);
}

/**
 * Prepares the run. When preparation fails, the agent container never starts, so this is the
 * only place that can tell forge: it reports the run's output document with status failed.
 */
export async function prepare(settings: Settings): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    await prepareRun(settings);
  } catch (err) {
    if (forgeEnabled(settings) && settings.ticketId) {
      const taskFile = join(settings.metaDir, TASK_FILE);
      const document: OutputDocument = {
        version: 1,
        run_id: settings.runId,
        ticket_id: settings.ticketId,
        agent_type: settings.agentType,
        status: 'failed',
        error: `prepare failed: ${err instanceof Error ? err.message : errorMessage(err)}`,
        task: existsSync(taskFile) ? readFileSync(taskFile, 'utf8') : '',
        summary: '',
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      };
      printOutputDocument(document);
      try {
        await reportEnded(settings, document);
      } catch (reportError) {
        log(`WARNING: could not report the failure to forge: ${errorMessage(reportError)}`);
      }
    }
    throw err;
  }
}
