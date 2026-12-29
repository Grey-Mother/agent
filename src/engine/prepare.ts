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
import type { GitOptions } from './exec.ts';
import { appLogin, mintToken, revokeToken } from './github-app.ts';
import { catalogMarkdown, githubGet, listInstallationRepos } from './github.ts';
import { errorMessage, fail, log } from './log.ts';
import { isListOf, isRecord, isSucceeded, isText, parseOutputDocument, printOutputDocument, readRepos } from './output.ts';
import { EFFORT_FILE, MODEL_FILE, SUBAGENTS_FILE, SYSTEM_PROMPT_FILE, TASK_FILE, TICKET_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import { checkForge, fetchArtifactContent, fetchInstructions, forgeEnabled, isTicketPullRequest, reportEnded } from './forge-api.ts';
import type { ArtifactReference, InstructionsTicket, RunInstructions } from './forge-api.ts';
import { writeTicketArtifacts } from './ticket-artifacts.ts';
import type { Access, ArtifactContent, CloneRequest, OutputDocument, PrepareContext, RepoRecord, RunStart, RunTicket, TicketPullRequest } from './types.ts';

// NOTE: what the previous run's output document stands in for, without forge
type StandIn = Pick<RunStart, 'ticket' | 'artifacts'>;

const REPO_DIR = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const EMPTY_START: RunStart = { task: '', systemPrompt: '', model: '', effort: '', subagents: [], ticket: { repositories: [], pull_requests: [] }, artifacts: [] };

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
  const { task, model = '', effort, subagents = [], system_prompt: systemPrompt = '' }: RunInstructions = instructions;
  const { organization, repositories, pull_requests: pullRequests = [], artifacts: listed = [] }: InstructionsTicket = instructions.context.ticket;
  // NOTE: all at once: fetchInstructions refused a list over forge's 50, and the answers keep the ticket's order
  const reads: Promise<ArtifactContent>[] = listed.map((reference) => readArtifact(settings, reference));
  const artifacts: ArtifactContent[] = await Promise.all(reads);
  const ticket: RunStart['ticket'] = { ...(organization && { organization }), repositories, pull_requests: pullRequests };
  const start: RunStart = { task, systemPrompt, model, effort: effort ?? '', subagents, ticket, artifacts };

  return start;
}

function isSameLogin(first: string, second: string): boolean {
  const same: boolean = first.toLowerCase() === second.toLowerCase();

  return same;
}

/**
 * The organization (or user account) the run's GitHub App is installed on: the `org` key of the
 * mounted Secret. Where the chart has several organizations, the Job also names the one the run
 * was started for (GITHUB_ORG), which is what picked the Secret: a Secret without `org` is that
 * organization's, and one that names another organization stops the run.
 */
function ownerOf(settings: Settings): string {
  const file: string = join(settings.githubAppDir, 'org');
  const named: string = existsSync(file) ? readTrimmed(file) : '';
  const started: string = settings.githubOrg;

  if (named && started && !isSameLogin(named, started)) {
    fail(`this run was started for the organization '${started}', but the GitHub App Secret mounted at ${settings.githubAppDir} is the one of '${named}': its key org must name the organization the Secret is named after`);
  }

  const owner: string = named || started;

  return owner;
}

// NOTE: before any token is minted: a run must never work on one organization's ticket with the GitHub App of another
function checkOrganization(settings: Settings, owner: string, { ticket }: RunStart): void {
  const organization: string | undefined = ticket.organization;

  // NOTE: with several organizations forge must say whose ticket it is; without forge no ticket can, and the Job's organization stands
  if (!organization && forgeEnabled(settings) && settings.githubOrg) {
    fail(`forge did not say which organization the ticket belongs to, so it cannot be checked against '${settings.githubOrg}', which this run was started for: with github.organizations set in the chart, forge must send the ticket's organization`);
  }

  if (!organization || !owner || isSameLogin(organization, owner)) return;

  fail(`the ticket belongs to the organization '${organization}', but this run has the GitHub App of '${owner}': it was started for the wrong organization`);
}

function isArtifactContent(value: unknown): value is ArtifactContent {
  const artifact: boolean = isRecord(value) && isText(value.content);

  return artifact;
}

function isBases(value: unknown): value is Record<string, string> {
  const bases: boolean = isRecord(value) && isListOf(Object.values(value), isText);

  return bases;
}

function listIn(result: Record<string, unknown>, name: string): unknown[] {
  const value: unknown = result[name];
  const list: unknown[] = Array.isArray(value) ? value : [];

  return list;
}

// NOTE: the shape only; which repositories get a token is each agent type's check
function repositoriesIn(result: Record<string, unknown>, name: string): string[] {
  const list: unknown[] = listIn(result, name);

  if (!isListOf(list, isText)) return fail(`the input (input.json) is not usable: result.${name} is not a list of owner/name`);

  return list;
}

function pullRequestsIn(result: Record<string, unknown>): TicketPullRequest[] {
  const list: unknown[] = listIn(result, 'pull_requests');

  if (!isListOf(list, isTicketPullRequest)) return fail('the input (input.json) is not usable: each of result.pull_requests needs a repository, a number and a url');

  return list;
}

function basesIn(result: Record<string, unknown>): Record<string, string> {
  const bases: unknown = result.bases ?? {};

  if (!isBases(bases)) return fail('the input (input.json) is not usable: result.bases is not a map of owner/name to a branch');

  return bases;
}

// NOTE: an artifact needs its content to become a file; one without it is left out, and the log says how many
function artifactsIn(result: Record<string, unknown>): ArtifactContent[] {
  const list: unknown[] = listIn(result, 'artifacts');
  const artifacts: ArtifactContent[] = list.filter(isArtifactContent);
  const dropped: number = list.length - artifacts.length;

  if (dropped) log(`WARNING: left out ${dropped} artifact(s) of the input (input.json) that have no content`);

  return artifacts;
}

/**
 * Without forge, the previous run's output document stands in for the ticket: a plan run's
 * repositories and plan, a code run's pull requests. What a run made (result.artifacts, with
 * content) reaches the next one as the ticket's artifacts would.
 */
function ticketOf(document: OutputDocument): StandIn {
  const result: Record<string, unknown> = isRecord(document.result) ? document.result : {};
  const ticket: RunStart['ticket'] = {
    repositories: repositoriesIn(result, 'repositories'),
    pull_requests: pullRequestsIn(result),
    bases: basesIn(result),
    reference_repositories: repositoriesIn(result, 'reference_repositories'),
  };
  const artifacts: ArtifactContent[] = artifactsIn(result);
  const stood: StandIn = { ticket, artifacts };

  return stood;
}

// NOTE: a run started by hand: its input ConfigMap may hold the previous run's output as input.json
function startFromInput(settings: Settings): RunStart {
  const file: string = join(settings.runInputDir, 'input.json');

  if (!existsSync(file)) return EMPTY_START;

  const text: string = readFileSync(file, 'utf8');
  const document: OutputDocument = parseOutputDocument(text, 'the input (input.json)');

  if (!isSucceeded(document.status)) {
    fail(`the previous run did not succeed (run ${document.run_id}, status: ${document.status}); refusing to continue from it`);
  }

  log(`input: output of a previous '${document.agent_type}' run (${document.run_id})`);

  const stood: StandIn = ticketOf(document);
  const start: RunStart = { ...EMPTY_START, task: document.task, ...stood };

  return start;
}

// NOTE: forge is asked before any token is minted: it has no instructions for a run that has ended, so a pod that starts late stops here
async function loadStart(settings: Settings): Promise<RunStart> {
  if (!forgeEnabled(settings)) return startFromInput(settings);

  const start: RunStart = await startFromForge(settings);

  return start;
}

// NOTE: a task given with the request (the run's input ConfigMap) wins over the one that came with the input, forge's included: it is how a person gives a run other words
function taskOf(settings: Settings, start: RunStart): string {
  const file: string = join(settings.runInputDir, 'task');
  const given: string = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const task: string = given.trim() ? given : start.task;

  return task;
}

// NOTE: forge's system prompt replaces the agent type's own and the ConfigMap's, and its model the deployment's; without one the run keeps those
function saveInstructions(settings: Settings, { systemPrompt, model, effort, subagents }: RunStart): void {
  const promptFile: string = join(settings.metaDir, SYSTEM_PROMPT_FILE);
  const modelFile: string = join(settings.metaDir, MODEL_FILE);
  const effortFile: string = join(settings.metaDir, EFFORT_FILE);
  const subagentsFile: string = join(settings.metaDir, SUBAGENTS_FILE);

  if (systemPrompt.trim()) {
    writeFileSync(promptFile, systemPrompt);
    log(`system prompt: from forge's instructions (${systemPrompt.length} characters)`);
  }

  if (model) {
    writeFileSync(modelFile, model);
    log(`model: ${model}, from forge's instructions`);
  }

  if (effort) {
    writeFileSync(effortFile, effort);
    log(`effort: ${effort}, from forge's instructions`);
  }

  if (subagents.length) {
    const saved: string = JSON.stringify(subagents, null, 2);
    const names: string = subagents.map(({ name }) => name).join(', ');
    writeFileSync(subagentsFile, saved);
    log(`subagents: ${names}, from forge's instructions`);
  }
}

// NOTE: writes what the agent container reads back (the task, the ticket, forge's system prompt, models and efforts) and the ticket's artifacts as files
function saveStart(settings: Settings, start: RunStart, task: string): RunTicket {
  const taskFile: string = join(settings.metaDir, TASK_FILE);
  const ticketFile: string = join(settings.metaDir, TICKET_FILE);
  const artifacts: RunTicket['artifacts'] = writeTicketArtifacts(settings, start.artifacts);
  const ticket: RunTicket = { ...start.ticket, artifacts };
  const saved: string = JSON.stringify(ticket, null, 2);

  writeFileSync(taskFile, task);
  saveInstructions(settings, start);
  writeFileSync(ticketFile, saved);
  log(`ticket: ${ticket.repositories.length} repositories, ${ticket.pull_requests.length} pull request(s), ${ticket.artifacts.length} artifact(s)`);

  return ticket;
}

function isDoc(file: string): boolean {
  const doc: boolean = file.endsWith('.md');

  return doc;
}

// NOTE: the organization's own docs (architecture, conventions), from the ConfigMap org-context into the workspace
function copyContextDocs(settings: Settings): void {
  const files: string[] = existsSync(settings.contextSrcDir) ? readdirSync(settings.contextSrcDir) : [];
  const docs: string[] = files.filter(isDoc);

  for (const file of docs) {
    const from: string = join(settings.contextSrcDir, file);
    const to: string = join(settings.contextDir, file);

    cpSync(from, to, { dereference: true });
  }

  log(`organization context: ${docs.length} doc(s)`);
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

function isWrite(access: Access): boolean {
  const write: boolean = access === 'write';

  return write;
}

function isEmpty(text: string): boolean {
  const empty: boolean = text === '';

  return empty;
}

function isYes(answer: string): boolean {
  const yes: boolean = answer === 'true';

  return yes;
}

/**
 * Whether the clone's depth cut off the commit where the branch left the base. The branch's own
 * commits then run on to the end of the history. Asking git merge-base is not enough: a branch
 * that merged the base later has a common commit, and commits of the base would still count as its own.
 */
async function isHistoryCut(cwd: string, range: string): Promise<boolean> {
  const shallow: string = await git(['rev-parse', '--is-shallow-repository'], { cwd });
  const ends: string = await git(['rev-list', '--max-parents=0', range], { cwd });
  const cut: boolean = isYes(shallow) && !isEmpty(ends);

  return cut;
}

// NOTE: the commits GitHub's branch has on top of the base, oldest first; empty when GitHub does not have the branch
async function fetchEarlierWork(branch: string, { base, baseSha }: Pick<RepoRecord, 'base' | 'baseSha'>, remote: GitOptions & { cwd: string }): Promise<string[]> {
  const { cwd }: { cwd: string } = remote;
  const head: string = await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], remote);
  if (!head) return [];

  await git(['fetch', '--quiet', 'origin', branch], remote);
  const range: string = `${baseSha}..origin/${branch}`;
  const cut: boolean = await isHistoryCut(cwd, range);
  if (cut) await git(['fetch', '--quiet', '--unshallow', 'origin', base, branch], remote);

  const titles: string = await git(['log', '--reverse', '--format=%h %s', range], { cwd });
  const earlier: string[] = titles.split('\n').filter(Boolean);

  return earlier;
}

function hasCommits(commits: string[]): boolean {
  const some: boolean = commits.length > 0;

  return some;
}

// NOTE: puts the clone on the branch the run works on, and says which commits of an earlier build are on it
async function checkOutBranch(settings: Settings, request: CloneRequest, from: Pick<RepoRecord, 'base' | 'baseSha'>, remote: GitOptions & { cwd: string }): Promise<Pick<RepoRecord, 'branch' | 'earlier'>> {
  const { access, createBranch = isWrite(access), branch = settings.branch }: CloneRequest = request;
  if (!createBranch) return { branch: from.base };

  const earlier: string[] = request.branch ? await fetchEarlierWork(branch, from, remote) : [];
  const continued: boolean = hasCommits(earlier);
  const start: string = continued ? `origin/${branch}` : from.baseSha;
  await git(['checkout', '--quiet', '--no-track', '-b', branch, start], { cwd: remote.cwd });
  if (continued) log(`${request.repository} continues from ${branch}: ${earlier.length} commit(s) of an earlier build`);
  const checkedOut: Pick<RepoRecord, 'branch' | 'earlier'> = { branch, ...(continued && { earlier }) };

  return checkedOut;
}

function createContext(settings: Settings, owner: string, task: string, ticket: RunTicket): PrepareContext {
  const appFile = (name: string): string => join(settings.githubAppDir, name);
  const tokenDir = dirname(settings.githubTokenFile);

  const cloneRepo = async (request: CloneRequest): Promise<RepoRecord> => {
    const dir = request.repository.split('/').pop() ?? '';
    if (!REPO_DIR.test(dir) || dir === '.git') fail(`cannot clone ${request.repository}: unusable repository name`);
    const target = join(settings.workspace, dir);
    if (existsSync(target)) fail(`two repositories would both be cloned into ${target}`);
    log(`cloning ${request.repository} (${request.access})${request.base ? ` from ${request.base}` : ''}`);
    const auth = { tokenFile: request.tokenFile, host: settings.githubHost };
    await git(
      ['clone', '--quiet', '--depth', '50', ...(request.base ? ['--branch', request.base] : []), `${settings.gitBaseUrl}/${request.repository}.git`, target],
      auth,
    );
    const base = request.base ?? (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target }));
    const baseSha = await git(['rev-parse', 'HEAD'], { cwd: target });
    // --depth made the clone single-branch; let fetch and push track any branch.
    await git(['remote', 'set-branches', 'origin', '*'], { cwd: target });
    const checkedOut: Pick<RepoRecord, 'branch' | 'earlier'> = await checkOutBranch(settings, request, { base, baseSha }, { ...auth, cwd: target });
    const record: RepoRecord = { repository: request.repository, dir, access: request.access, base, baseSha, ...checkedOut };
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
    async mintToken(permissions, repositories) {
      if (!existsSync(appFile('private-key.pem'))) fail(`GitHub App key not found in ${settings.githubAppDir} (the github-app Secret)`);
      try {
        const minted = await mintToken({
          apiUrl: settings.githubApiUrl,
          owner,
          repositories,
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
  const owner: string = ownerOf(settings);
  writeFileSync(join(settings.metaDir, 'owner'), owner);

  // 1. What the run starts from: its task, forge's system prompt and model, and its ticket.
  const start: RunStart = await loadStart(settings);
  checkOrganization(settings, owner, start);
  const task: string = taskOf(settings, start);
  const ticket: RunTicket = saveStart(settings, start, task);

  // 2. Organization context docs.
  copyContextDocs(settings);

  // 3. What this agent type needs.
  await agent.prepare(createContext(settings, owner, task, ticket));

  if (existsSync(settings.githubTokenFile)) chmodSync(settings.githubTokenFile, 0o440);
  else log('note: this agent type has no GitHub token');
  log(`prepared: repositories cloned: ${readRepos(settings.metaDir).length}`);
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
