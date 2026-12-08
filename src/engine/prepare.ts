// Container 1 (init): prepare the run. The only container that holds the GitHub App key.
//   1. load the task and, for agent types that continue earlier work, the previous agent's output
//   2. copy the organization context docs into the workspace
//   3. run the agent type's own preparation: mint the short-lived tokens it needs, clone repositories
// It exits before the agent container starts, so the App key is gone before any model runs.
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadAgentType } from './agent-type.ts';
import { git } from './exec.ts';
import { mintToken } from './github-app.ts';
import { catalogMarkdown, githubGet, listInstallationRepos } from './github.ts';
import { errorMessage, fail, log } from './log.ts';
import { parseOutputDocument, printOutputDocument, readRepos } from './output.ts';
import type { Settings } from './settings.ts';
import { checkStateApi, fetchInput, reportFinished, stateApiEnabled } from './state-api.ts';
import type { CloneRequest, OutputDocument, PrepareContext, RepoRecord } from './types.ts';

const REPO_DIR = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function readTrimmed(file: string): string {
  return readFileSync(file, 'utf8').trim();
}

/** The previous agent's output: from the State API when there is one, else from the run's input ConfigMap. */
async function loadInput(settings: Settings): Promise<OutputDocument | null> {
  let input: OutputDocument | null = null;
  const file = join(settings.runInputDir, 'input.json');
  if (stateApiEnabled(settings)) {
    input = await fetchInput(settings);
  } else if (existsSync(file)) {
    input = parseOutputDocument(readFileSync(file, 'utf8'), 'the input (input.json)');
  }
  if (input && input.status !== undefined && input.status !== 'succeeded') {
    fail(`the previous run did not succeed (run ${input.run_id ?? '?'}, status: ${input.status}); refusing to continue from it`);
  }
  return input;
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
  checkStateApi(settings);
  const type = await loadAgentType(settings);
  log(`agent type: ${settings.agentType}   run: ${settings.runId}${settings.ticketId ? `   ticket: ${settings.ticketId}` : ''}`);

  for (const dir of [settings.contextDir, settings.agentInputDir, settings.agentOutputDir, settings.metaDir, dirname(settings.githubTokenFile)]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(settings.metaDir, 'repos.json'), '[]');
  const ownerFile = join(settings.githubAppDir, 'org');
  const owner = existsSync(ownerFile) ? readTrimmed(ownerFile) : '';
  writeFileSync(join(settings.metaDir, 'owner'), owner);

  // 1. Input. An agent type that starts from a task never asks for a previous output.
  const taskFile = join(settings.runInputDir, 'task');
  let task = existsSync(taskFile) ? readFileSync(taskFile, 'utf8') : '';
  let input: OutputDocument | null = null;
  if (type.input === 'previous') {
    input = await loadInput(settings);
    if (!input) {
      fail(
        stateApiEnabled(settings)
          ? `the State API has no previous output for ticket ${settings.ticketId}; the ${settings.agentType} agent cannot start without one`
          : `the ${settings.agentType} agent needs the previous agent's output (input.json in the run's input ConfigMap, or a State API)`,
      );
    }
    log(`input: output of a previous '${input.agent_type ?? '?'}' run (${input.run_id ?? '?'})`);
    // No task given with the request: continue the previous agent's task.
    if (!task.trim()) task = String(input.task ?? '');
    writeFileSync(join(settings.metaDir, 'input.json'), JSON.stringify(input, null, 2));
  }
  writeFileSync(join(settings.metaDir, 'task'), task);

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
  await type.prepare(createContext(settings, owner, task, input));

  if (existsSync(settings.githubTokenFile)) chmodSync(settings.githubTokenFile, 0o440);
  else log('note: this agent type has no GitHub token');
  log(`prepared: ${readRepos(settings.metaDir).length} repo(s) cloned`);
}

/**
 * Prepares the run. When preparation fails, the agent container never starts, so this is the
 * only place that can tell the State API: it reports the run as finished with status failed.
 */
export async function prepare(settings: Settings): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    await prepareRun(settings);
  } catch (err) {
    if (stateApiEnabled(settings) && settings.ticketId) {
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
        result: null,
        artifacts: [],
        usage: null,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      };
      printOutputDocument(document);
      try {
        await reportFinished(settings, document);
      } catch (reportError) {
        log(`WARNING: could not report the failure to the State API: ${errorMessage(reportError)}`);
      }
    }
    throw err;
  }
}
