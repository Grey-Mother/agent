// Mint a short-lived GitHub token limited to specific repositories and permissions.
//
// The master key is a GitHub App's private key (not a personal access token). Each token:
//   - works only on the repositories asked for. Every repository the App is installed on only
//     when no list is given at all; an empty list is an error, never "all"
//   - has only the permissions asked for, which can never be wider than the App's own
//   - expires after 1 hour (GitHub's fixed lifetime for these tokens)
//
// Only the prepare container runs this. No npm dependencies: Node's crypto and fetch.
import { createSign } from 'node:crypto';

export type Permissions = Record<string, 'read' | 'write'>;

/** Clone, push, open and update pull requests, comment, and read the checks (CI) with their logs. */
// NOTE: no `workflows`: agents must never change CI, which can expose secrets. Forge stops at plan a ticket whose plan changes .github/workflows/
export const WRITE_PERMISSIONS: Permissions = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
  metadata: 'read',
};

/** Clone and read code, pull requests and issues. Cannot change anything. */
export const READ_PERMISSIONS: Permissions = {
  contents: 'read',
  pull_requests: 'read',
  issues: 'read',
  metadata: 'read',
};

/** Read code, and write on pull requests only: enough to post a review, not enough to push. */
// NOTE: enough to ask which pull requests are open, and nothing else
export const PULL_REQUEST_READ_PERMISSIONS: Permissions = {
  pull_requests: 'read',
  metadata: 'read',
};

export const REVIEW_PERMISSIONS: Permissions = {
  contents: 'read',
  pull_requests: 'write',
  metadata: 'read',
};

export interface MintRequest {
  apiUrl: string;
  /** The organization (or user account) the App is installed on. */
  owner: string;
  /**
   * Repository names without the owner. Leave it out (undefined) for every repository of the
   * installation. An empty list is refused: a list that was filtered down to nothing must never
   * turn into access to everything.
   */
  repositories?: string[];
  appId: string;
  privateKey: string;
  permissions: Permissions;
}

export interface MintedToken {
  token: string;
  expiresAt: string;
  repositories: string[];
  permissions: Permissions;
}

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A JWT (9 minutes) that authenticates as the App itself. */
export function createAppJwt(appId: string, privateKey: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iat: nowSeconds - 60, // allow for clock drift
    exp: nowSeconds + 9 * 60,
    iss: String(appId), // App ID or Client ID
  };
  const unsigned = `${b64url(header)}.${b64url(payload)}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url');
  return `${unsigned}.${signature}`;
}

class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call(apiUrl: string, method: string, path: string, token: string, body?: unknown): Promise<any> {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new GitHubError(res.status, `GitHub API error ${res.status} on ${method} ${path}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

async function findInstallation(apiUrl: string, owner: string, jwt: string): Promise<number> {
  // The App can be installed on an organization or on a user account.
  for (const kind of ['orgs', 'users']) {
    try {
      const installation = await call(apiUrl, 'GET', `/${kind}/${encodeURIComponent(owner)}/installation`, jwt);
      return installation.id as number;
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 404) throw err;
    }
  }
  // The JWT was accepted (otherwise 401), so the App exists but is not installed on this owner.
  const app = await call(apiUrl, 'GET', '/app', jwt);
  const installs: any[] = await call(apiUrl, 'GET', '/app/installations?per_page=100', jwt);
  const where = installs.map((i) => `${i.account?.login} (${i.target_type})`).join(', ') || 'nowhere';
  const appOwner: string = app.owner?.login ?? '?';
  throw new Error(
    `GitHub App "${app.slug}" (owned by ${appOwner}) is not installed on "${owner}". It is installed on: ${where}. ` +
      `Install it from the App's page (Install App). ` +
      (appOwner.toLowerCase() === owner.toLowerCase()
        ? ''
        : `If "${owner}" is not offered there, the App is private to ${appOwner}: create the App under "${owner}", or make it public. `) +
      `If the button says "Request" and not "Install", an owner of "${owner}" must approve it first.`,
  );
}

/** The login the App acts under on GitHub (reviews, comments, commits through the API): <slug>[bot]. */
export async function appLogin(apiUrl: string, appId: string, privateKey: string): Promise<string> {
  const app = await call(apiUrl, 'GET', '/app', createAppJwt(appId, privateKey));
  if (typeof app.slug !== 'string' || !app.slug) throw new Error('GitHub did not return the App\'s slug (GET /app)');
  return `${app.slug}[bot]`;
}

/** Create a 1-hour token limited to `repositories` in `owner`, with `permissions`. */
export async function mintToken(req: MintRequest): Promise<MintedToken> {
  const scoped = req.repositories !== undefined;
  // Checked before anything is sent: [] must not be read as "no list", which GitHub takes as all.
  if (scoped && req.repositories?.length === 0) {
    throw new Error('the list of repositories is empty. An empty list is never "every repository": leave the list out to ask for all of them');
  }
  const jwt = createAppJwt(req.appId, req.privateKey);
  const installationId = await findInstallation(req.apiUrl, req.owner, jwt);
  const result = await call(req.apiUrl, 'POST', `/app/installations/${installationId}/access_tokens`, jwt, {
    ...(scoped ? { repositories: req.repositories } : {}),
    permissions: req.permissions,
  });
  return {
    token: result.token,
    expiresAt: result.expires_at,
    repositories: scoped ? (result.repositories ?? []).map((r: any) => r.full_name) : [`${req.owner}/* (all installed)`],
    permissions: result.permissions ?? req.permissions,
  };
}

// NOTE: a token that has done its job stops working now, and not an hour later
export async function revokeToken(apiUrl: string, token: string): Promise<void> {
  await call(apiUrl, 'DELETE', '/installation/token', token);
}
