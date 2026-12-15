// The public shapes of the engine: what an agent type is, and what a run produces.
import type { Permissions } from './github-app.ts';
import type { CatalogEntry } from './github.ts';
import type { ExecResult } from './exec.ts';
import type { Settings } from './settings.ts';

export type RunStatus = 'succeeded' | 'incomplete' | 'failed';

// NOTE: a resource a run made, by its address only; reported in result.artifacts, where forge saves it on the ticket
export interface RunArtifact {
  type: 'plan' | 'design' | 'data' | 'link';
  // NOTE: 1 to 300 characters
  name: string;
  // NOTE: https://, http:// or s3://, at most 512 characters, without a login
  url: string;
}

export interface Usage {
  model: string;
  steps: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost: number;
  errors: number;
}

/** What every run produces, whatever its agent type. It is also the next agent's input. */
export interface OutputDocument {
  version: 1;
  run_id: string;
  ticket_id: string | null;
  agent_type: string;
  status: RunStatus;
  /** Why the run did not succeed; left out when it did. */
  error?: string;
  task: string;
  /** The agent's final message. */
  summary: string;
  // NOTE: the agent type's own, except artifacts, pull_requests, reviews and risk, whose shape forge fixes; left out when the run failed before a result existed
  result?: unknown;
  /** Left out when the model never ran. */
  usage?: Usage;
  started_at: string;
  finished_at: string;
}

/** One OpenCode permission rule. Later rules win. */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'ask' | 'deny';
}

export type Access = 'read' | 'write';

/** A repository cloned for this run. */
export interface RepoRecord {
  /** owner/name */
  repo: string;
  /** Folder name inside the workspace. */
  dir: string;
  access: Access;
  /** The branch the clone started from. */
  base: string;
  /** The commit the clone started from. */
  baseSha: string;
}

export interface CloneRequest {
  tokenFile: string;
  repo: string;
  access: Access;
  /** Branch to start from. Default: the repository's default branch. */
  base?: string;
  /** Create the run's branch (agent/<run-id>) in the clone. Default: true for write access. */
  createBranch?: boolean;
}

/** What a hook can use in the prepare container. This is the only place tokens are minted. */
export interface PrepareContext {
  settings: Settings;
  /** The organization (or user account) the GitHub App is installed on. */
  owner: string;
  task: string;
  /** The previous agent's output. Null when this agent type starts from a task. */
  input: OutputDocument | null;
  log(message: string): void;
  fail(message: string): never;
  /**
   * Mints a 1-hour token for the named repositories (names without the owner). Leave `repos`
   * out for every repository the App is installed on. An empty list fails the run.
   */
  mintToken(permissions: Permissions, repos?: string[]): Promise<string>;
  /** The login the App acts under on GitHub: <app slug>[bot]. */
  appLogin(): Promise<string>;
  /** Hands this token to the agent container. Call it at most once. */
  writeRunToken(token: string): Promise<string>;
  /**
   * Uses a token that must not reach the agent container. Afterwards the file is removed and the
   * token is revoked on GitHub, so never pass the run's own token.
   */
  withTempToken<T>(token: string, use: (tokenFile: string) => Promise<T>): Promise<T>;
  cloneRepo(request: CloneRequest): Promise<RepoRecord>;
  /** Runs git inside the workspace with the given token. */
  git(args: string[], options: { cwd: string; tokenFile?: string }): Promise<string>;
  /** Writes _context/REPOS.md and repos.json: every repository the token can see. */
  writeRepoCatalog(tokenFile: string): Promise<CatalogEntry[]>;
  /** GET on the GitHub REST API with the given token. */
  github(tokenFile: string, path: string): Promise<any>;
  /** Writes a file the agent can read: <workspace>/_input/<name>. */
  writeInputFile(name: string, content: string): void;
  /** Writes a file the agent can read but not change: <meta>/<name>. */
  writeMeta(name: string, content: string): void;
}

/** What a hook can use in the agent container. */
export interface RunContext {
  settings: Settings;
  owner: string;
  task: string;
  input: OutputDocument | null;
  /** The repositories prepare cloned. */
  repos: RepoRecord[];
  /** When the agent container started, ISO 8601. */
  startedAt: string;
  log(message: string): void;
  fail(message: string): never;
  /** <workspace>/_output/<name>, or null when the agent did not write it. */
  readOutputFile(name: string): string | null;
  /** <meta>/<name>, or null. */
  readMeta(name: string): string | null;
  /** Runs git with the run's token. Does not throw on a non-zero exit. */
  git(args: string[], cwd: string): Promise<ExecResult>;
  /** GET on the GitHub REST API with the run's token. */
  github(path: string): Promise<any>;
}

export interface AgentResult {
  result: unknown;
  /** Default: succeeded. Use incomplete when the work is only partly delivered. */
  status?: 'succeeded' | 'incomplete';
  /** One line for the pod's termination message and the log. */
  message?: string;
  // NOTE: resources the run made; the engine reports them as result.artifacts
  artifacts?: RunArtifact[];
}

/**
 * An agent type: agents/<type>/agent.ts default-exports one of these.
 * Everything else about a run (the pod, credentials, OpenCode, limits, reports) is shared.
 */
export interface AgentType {
  /** 'task': starts from a task in the request. 'previous': starts from the previous agent's output. */
  input: 'task' | 'previous';
  /** prepare container: decide which tokens to mint and what to clone. */
  prepare(ctx: PrepareContext): Promise<void>;
  /** agent container: extra OpenCode permission rules for this type. */
  permissions?(ctx: RunContext): PermissionRule[];
  /** agent container: the facts of this run, added after the task. */
  prompt(ctx: RunContext): string;
  /** agent container, after OpenCode exits: check what really exists and build the result. */
  result(ctx: RunContext): Promise<AgentResult>;
  /** agent container: a readable summary of the result for the log. */
  show?(ctx: RunContext, result: unknown): string;
}
