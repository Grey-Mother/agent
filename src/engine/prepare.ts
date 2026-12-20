// Container 1 (init): prepare the run. The only container that holds the GitHub App key.
//   1. load what the run starts from: its task and, for agent types that continue earlier work,
//      the previous agent's output. With forge both come from there, and so do the artifacts
//      people attached to the ticket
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
import { isOutputDocument, isSucceeded, parseOutputDocument, printOutputDocument, readRepos } from './output.ts';
import type { Settings } from './settings.ts';
import { checkForge, fetchPrompt, fetchTicketArtifacts, reportEnded, forgeEnabled } from './forge-api.ts';
import type { TicketArtifact } from './forge-api.ts';
import type { RunPrompt } from './forge-api.ts';
import { writeTicketArtifacts } from './ticket-artifacts.ts';
import type { AgentType, CloneRequest, OutputDocument, PrepareContext, RepoRecord } from './types.ts';

const REPO_DIR = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function readTrimmed(file: string): string {
  return readFileSync(file, 'utf8').trim();
}

/**
 * What the run starts from. With forge it comes from there, whatever the agent type.
 * Without one, an agent type that continues earlier work reads the previous agent's output from
 * the run's input ConfigMap. Forge's /prompt answer and the ConfigMap's input.json are the same
 * document: what the run starts from.
 */
async function loadInput(settings: Settings, type: AgentType): Promise<RunPrompt | null> {
  if (forgeEnabled(settings)) {
    const input: RunPrompt | null = await fetchPrompt(settings);
    // NOTE: also what stops a pod that starts late: forge has no prompt for a run that has ended
    if (!input) {
      fail(`forge has no prompt for run ${settings.runId} of ticket ${settings.ticketId}: it does not know the run, the run has ended, or there is nothing to continue from`);
    }
    return input;
  }
  const file = join(settings.runInputDir, 'input.json');
  if (type.input === 'previous' && existsSync(file)) return parseOutputDocument(readFileSync(file, 'utf8'), 'the input (input.json)');
  return null;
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

function createContext(settings: Settings, owner: string, task: string, input: OutputDocument | null): PrepareContext {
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
    input,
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

  // 1. Input. Only an agent type that continues earlier work treats it as a previous output;
  // for one that starts from a task, forge's document just carries that task.
  const taskFile = join(settings.runInputDir, 'task');
  let task = existsSync(taskFile) ? readFileSync(taskFile, 'utf8') : '';
  const loaded = await loadInput(settings, agent);
  let input: OutputDocument | null = null;
  if (agent.input === 'previous') {
    if (!loaded) fail(`the ${settings.agentType} agent needs the previous agent's output (input.json in the run's input ConfigMap, or forge)`);
    // NOTE: a task alone (forge's answer for a ticket that skipped plan) leaves the input empty, and the agent type decides
    if (isOutputDocument(loaded)) {
      if (!isSucceeded(loaded.status)) {
        fail(`the previous run did not succeed (run ${loaded.run_id}, status: ${loaded.status}); refusing to continue from it`);
      }
      input = loaded;
      log(`input: output of a previous '${input.agent_type}' run (${input.run_id})`);
      writeFileSync(join(settings.metaDir, 'input.json'), JSON.stringify(input, null, 2));
    }
  }
  // No task given with the request (the run's input ConfigMap): the task comes with the input.
  if (!task.trim() && loaded) task = loaded.task;
  writeFileSync(join(settings.metaDir, 'task'), task);

  // NOTE: the ticket's artifacts are not in forge's /prompt answer: forge returns them with the ticket
  if (forgeEnabled(settings)) {
    const artifacts: TicketArtifact[] = await fetchTicketArtifacts(settings);
    writeTicketArtifacts(settings, artifacts);
    log(`ticket artifacts: ${artifacts.length}`);
  }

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
  await agent.prepare(createContext(settings, owner, task, input));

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
      const taskFile = join(settings.metaDir, 'task');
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
