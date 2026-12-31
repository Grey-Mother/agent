// The public shapes of the engine: what an agent type is, and what a run produces.
import type { ExecResult, GitOptions } from './exec.ts';
import type { Permissions } from './github-app.ts';
import type { CatalogEntry } from './github.ts';
import type { Settings } from './settings.ts';
import type { Shutdown } from './shutdown.ts';

export type RunStatus = 'succeeded' | 'incomplete' | 'failed';

export type ArtifactType = 'plan' | 'design' | 'data' | 'link' | 'image';

export type ImageStage = 'before' | 'after';
// NOTE: forge also knows tablet, which no run takes; people read mobile as "phone"
export type ImageSize = 'desktop' | 'mobile';

/** What an image artifact shows. Forge pairs a before and an after of one run by screen and size. */
export interface ArtifactImage {
  stage: ImageStage;
  // NOTE: 1 to 100 characters
  screen: string;
  size: ImageSize;
}

// NOTE: something a run made, with its whole content; the engine saves it in forge and reports its id in result.artifacts
export interface RunArtifact {
  type: ArtifactType;
  // NOTE: 1 to 300 characters
  name: string;
  // NOTE: the whole artifact, at most 1 MB; a link's content is its link, an image's a data URL
  content: string;
  // NOTE: forge needs it for an image and refuses it for any other type
  image?: ArtifactImage;
}

// NOTE: a pull request of the run's ticket, as forge lists it
export interface TicketPullRequest {
  /** owner/name, in any case: forge saves it lower-cased. */
  repository: string;
  number: number;
  url: string;
  // NOTE: when it was merged; left out until then
  merged?: string;
}

// NOTE: an artifact of the run's ticket as the agent gets it: prepare wrote its content to a file
export interface TicketArtifact {
  type: ArtifactType;
  name: string;
  /** Relative to the workspace, for example _input/artifacts/1-plan.md. */
  file: string;
}

// NOTE: an artifact with its content, as prepare read it from forge or from the previous run's output
export interface ArtifactContent {
  type: unknown;
  name: unknown;
  content: string;
}

/**
 * The ticket a run works on, cut down to what a run reads. With forge it is the context of the
 * run's instructions. Without forge, the previous run's output document stands in for it.
 */
export interface RunTicket {
  /** The GitHub organization the ticket belongs to, as forge names it. Left out when it names none. */
  organization?: string;
  /** owner/name of the repositories a run may change. */
  repositories: string[];
  /** The ticket's pull requests; empty before a code run opened any. */
  pull_requests: TicketPullRequest[];
  artifacts: TicketArtifact[];
  // NOTE: only a run started by hand has the next two: forge's ticket names no base branch and no repository to read
  bases?: Record<string, string>;
  reference_repositories?: string[];
}

/** How much a model reasons, as forge names it. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A subagent as forge names it. What it leaves out is decided by resolveModels. */
export interface SubagentSetting {
  name: string;
  model?: string;
  effort?: Effort;
}

/** One agent's model and effort. A left-out effort means that none is sent, so the model's own default applies. */
export interface AgentModel {
  model: string;
  // NOTE: text, as the effort of LLM_MODEL_OPTIONS can be a level forge does not know
  effort?: string;
}

export interface SubagentModel extends AgentModel {
  name: string;
}

/** The models of a run as forge and the deployment name them. */
export interface NamedModels {
  worker: AgentModel;
  subagents: SubagentSetting[];
}

/** The same, with the model and the effort of every subagent decided. */
export interface RunModels {
  worker: AgentModel;
  subagents: SubagentModel[];
}

/** The models of a run, and the API of the gateway they use. */
export interface DecidedModels {
  models: RunModels;
  // NOTE: what chooseApi gave: apiOf says which models use it. A run on an AI plan uses none
  api: LlmApi;
}

/** A model's options with the effort taken out of them. */
export interface SplitOptions {
  options: Record<string, unknown>;
  effort?: string;
}

// NOTE: what a run starts from, whether forge or the run's input ConfigMap gave it
export interface RunStart {
  task: string;
  // NOTE: empty when the source gives none: the run then keeps the agent type's own
  systemPrompt: string;
  // NOTE: empty when the source names none: the run then keeps the model of its deployment
  model: string;
  // NOTE: empty when the source names none: the run then keeps the effort of its deployment
  effort: Effort | '';
  // NOTE: the checks and advisors the worker can start; empty when the source names none
  subagents: SubagentSetting[];
  ticket: Omit<RunTicket, 'artifacts'>;
  artifacts: ArtifactContent[];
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

// NOTE: forge had no token to give, Claude did not take it, or the plan reached its limit
export type FallbackReason = 'no_token' | 'refused' | 'limit';

/** What every run produces, whatever its agent type. Without forge it is also the next agent's input. */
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
  // NOTE: the agent type's own, except artifacts, pull_requests, reviews, repositories and risk, whose shape forge fixes; left out when the run failed before a result existed
  result?: unknown;
  /** Left out when the model never ran. */
  usage?: Usage;
  /** Why the ticket creator's AI plan could not pay for the run; left out when that is not why it failed. */
  fallback_reason?: FallbackReason;
  started_at: string;
  finished_at: string;
}

// NOTE: step: a sentence by the agent. tool: one tool call. error: a call that failed, or an error of the run
export type RunEventType = 'step' | 'tool' | 'error';

/** One thing the agent did, as forge takes it. */
export interface RunEvent {
  /** Counts up in the run, from 1. */
  seq: number;
  time: string;
  type: RunEventType;
  text: string;
}

export type ReportEvent = (type: RunEventType, text: string) => void;

/** Sends one batch, in one attempt, and answers forge's HTTP status. Rejects when there was no answer. */
export type SendEvents = (events: RunEvent[]) => Promise<number>;

/** One OpenCode permission rule. Later rules win. */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'ask' | 'deny';
}

/** One MCP call inside a Code Mode script, as OpenCode's tool_use event lists it. */
export interface ScriptCall {
  tool?: string;
  status?: string;
}

/** The state of a tool call in OpenCode's tool_use event: only what the engine reads. */
export interface ToolState {
  status?: string;
  input?: unknown;
  error?: unknown;
  output?: unknown;
  // NOTE: exit is the exit code of a shell command, which is "completed" whatever its code
  metadata?: { metadata?: { error?: boolean; toolCalls?: ScriptCall[]; exit?: number } };
}

/** The part of OpenCode's tool_use event. */
export interface ToolPart {
  tool?: string;
  state?: ToolState;
}

/** The API of the LLM gateway a run talks to. */
export type LlmApi = 'openai' | 'anthropic';

/** What a deployment asks for: one of the two, or auto to let the run choose by its model. */
export type LlmApiSetting = 'auto' | LlmApi;

/**
 * What the gateway's answer to the check of the Anthropic Messages route says: it serves the
 * route, it does not, the answer shows neither, or it gave none that a later try could not change.
 */
export type RouteState = 'served' | 'missing' | 'unclear' | 'unavailable';

export interface RouteCheck {
  state: RouteState;
  /** What the gateway answered, in words, for the log. */
  answer: string;
}

/** How often one MCP server was called in a run. */
export interface McpCount {
  calls: number;
  failed: number;
}

export type Access = 'read' | 'write';

/** A repository cloned for this run. */
export interface RepoRecord {
  /** owner/name */
  repository: string;
  /** Folder name inside the workspace. */
  dir: string;
  access: Access;
  /** The branch the clone started from. In a continued build still the default branch, where the pull request goes. */
  base: string;
  /** The commit of `base` the clone started from. */
  baseSha: string;
  /** The branch the clone is on: the one a write run pushes to. */
  branch: string;
  /** Commits of an earlier build the clone starts from, oldest first, as "<short sha> <title>". Left out when there are none. */
  earlier?: string[];
}

export interface CloneRequest {
  tokenFile: string;
  /** owner/name */
  repository: string;
  access: Access;
  /** Branch to start from. Default: the repository's default branch. */
  base?: string;
  /** Create the run's branch (settings.branch) in the clone. Default: true for write access. */
  createBranch?: boolean;
  /** The branch to work on, in place of the run's own. The clone starts from it when GitHub already has it. */
  branch?: string;
}

/** What a hook can use in the prepare container. This is the only place tokens are minted. */
export interface PrepareContext {
  settings: Settings;
  /** The organization (or user account) the GitHub App is installed on. */
  owner: string;
  task: string;
  /** The run's ticket: its repositories, pull requests and artifacts. */
  ticket: RunTicket;
  log(message: string): void;
  fail(message: string): never;
  /**
   * Mints a 1-hour token for the named repositories (names without the owner). Leave `repositories`
   * out for every repository the App is installed on. An empty list fails the run.
   */
  mintToken(permissions: Permissions, repositories?: string[]): Promise<string>;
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
  /** The run's ticket, as prepare saved it. */
  ticket: RunTicket;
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

// NOTE: runs git in one clone, with everything but its arguments decided
export type Git = (...args: string[]) => Promise<ExecResult>;

// NOTE: how the engine saves one clone's work: where, for how long, and what must not be in it
export interface SaveOptions extends GitOptions {
  cwd: string;
  signal: AbortSignal;
  secrets: readonly string[];
}

export interface AgentResult {
  result: unknown;
  /** Default: succeeded. Use incomplete when the work is only partly delivered. */
  status?: 'succeeded' | 'incomplete';
  /** One line for the pod's termination message and the log. */
  message?: string;
  // NOTE: what the run made, with its content; the engine saves each in forge and reports their ids as result.artifacts
  artifacts?: RunArtifact[];
}

/** What a run did about screenshots of its UI change: result.screenshots. */
export interface ScreenshotSummary {
  // NOTE: the images the engine could use
  taken: number;
  // NOTE: the images forge saved
  saved: number;
  // NOTE: why some are missing, or ''
  reason: string;
}

export interface Screenshots {
  // NOTE: the images to save in forge
  artifacts: RunArtifact[];
  // NOTE: left out when the ticket has no UI change
  summary?: ScreenshotSummary;
}

// NOTE: one entry of screenshots.json whose fields can be used; its files are not checked yet
export interface ScreenshotEntry {
  record: RepoRecord;
  screen: string;
  state: string;
  size: ImageSize;
  files: Record<ImageStage, string | null>;
}

// NOTE: an entry with the bytes of the images that passed the checks
export interface Screenshot extends ScreenshotEntry {
  // NOTE: the screen and its state, as forge pairs the images by it
  text: string;
  images: Partial<Record<ImageStage, Buffer>>;
}

// NOTE: why an image is missing; without a repository it is said in every pull request the screenshots go to
export interface ScreenshotNote {
  repository?: string;
  text: string;
}

export interface ScreenshotHandover {
  entries: unknown[];
  reason: string;
}

export interface CheckedScreenshots {
  shots: Screenshot[];
  notes: ScreenshotNote[];
}

// NOTE: ends OpenCode at its timeout or when the run has to stop; `clear` is for when it has ended
export interface Stopper {
  hasTimedOut(): boolean;
  clear(): void;
}

export interface CheckedWork {
  // NOTE: null when the check itself failed; `error` then says why
  result: AgentResult | null;
  error: string;
}

// NOTE: what the steps after OpenCode work with
export interface Delivery {
  agent: AgentType;
  settings: Settings;
  ctx: RunContext;
  env: NodeJS.ProcessEnv;
  secrets: readonly string[];
  shutdown: Shutdown;
  // NOTE: why the run failed already, or ''
  runError: string;
  base: Pick<OutputDocument, 'summary' | 'usage' | 'fallback_reason'>;
  // NOTE: saves the work once, however often it is called
  save: () => Promise<void>;
}

// NOTE: what every step of publishing one run's screenshots needs
export interface ScreenshotJob {
  ctx: RunContext;
  env: NodeJS.ProcessEnv;
  secrets: readonly string[];
  // NOTE: the one limit of all git and GitHub calls
  signal: AbortSignal;
  // NOTE: aborted when the run has to stop; part of the limit above
  stop: AbortSignal;
}

export interface PullRequestHead {
  number: number;
  sha: string;
}

// NOTE: where the images of a repository are: the commit that has them, or why there is none
export interface PushedScreenshots {
  sha: string;
  problem: string;
}

export interface ScreenshotSection {
  shots: Screenshot[];
  // NOTE: what the address of each image starts with; '' when none can be shown
  imagesUrl: string;
  reason: string;
}

// NOTE: the images forge has room for, and why the others are not among them
export interface PickedScreenshots {
  artifacts: RunArtifact[];
  reason: string;
}

// NOTE: a format forge takes, with how its file starts
export interface ImageFormat {
  extension: string;
  hasSignature(bytes: Buffer): boolean;
}

/**
 * An agent type: agents/<type>/agent.ts default-exports one of these.
 * Everything else about a run (the pod, credentials, OpenCode, limits, reports) is shared.
 */
export interface AgentType {
  /** The engine publishes the screenshots the agent hands over (docs/screenshots.md). Default: false. */
  screenshots?: boolean;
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

// NOTE: an MCP server forge gave this run: it is called with the header `<header>: <prefix><token>`
export interface ForgeMcpServer {
  name: string;
  url: string;
  header: string;
  prefix: string;
  token: string;
}

export interface ForgeMcp {
  servers: ForgeMcpServer[];
  // NOTE: every token of the answer, of a skipped server too, to be hidden
  tokens: string[];
}
