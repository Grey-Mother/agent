# Adding an agent type

An agent type is a folder:

```
agents/<type>/agent.ts            the hooks: the only code that differs per agent type
agents/<type>/system-prompt.md    the agent's standing instructions
agents/<type>/skills/<id>/SKILL.md  optional recipes for recurring jobs
```

Everything else is shared: the pod, the credentials, OpenCode, the limits, the reports. The
folder name is the type's name: lowercase letters, digits and dashes.

## The hooks

`agent.ts` default-exports an object ([`AgentType`](../src/engine/types.ts)):

| Hook | Runs in | What it decides |
|---|---|---|
| `prepare(ctx)` | prepare | Which tokens to mint and what to clone |
| `permissions(ctx)` | agent | Optional. Extra OpenCode permission rules for this type |
| `prompt(ctx)` | agent | The facts of this run, added after the task: repositories, branch, where to write the output |
| `result(ctx)` | agent | After OpenCode exits: check what really exists and build the result |
| `show(ctx, result)` | agent | Optional. A readable summary of the result for the log |

`screenshots: true` next to the hooks makes the engine publish the screenshots the agent hands over
([screenshots.md](screenshots.md)). Of the built-in types only code sets it.

Hooks get everything they need through `ctx`: `ctx.mintToken`, `ctx.cloneRepo`,
`ctx.writeRepoCatalog`, `ctx.github`, `ctx.git`, `ctx.readOutputFile`, `ctx.fail` and more.
[`PrepareContext` and `RunContext`](../src/engine/types.ts) list them all.

What a run starts from is the same for every type, and the engine has fetched it before any
hook runs: `ctx.task`, and `ctx.ticket` with the ticket's `repositories`, its `pull_requests`
and its `artifacts` (each already a file in the workspace). With forge they come from the run's
instructions ([forge-api.md](forge-api.md#the-instructions)); a type takes from them what it
needs and fails the run in `prepare` when that is missing.

## An example

An `audit` type that reads the organization's code and writes a report:

```ts
import { READ_PERMISSIONS } from '../../src/index.ts';
import type { AgentType } from '../../src/index.ts';

const audit: AgentType = {
  async prepare(ctx) {
    if (!ctx.task.trim()) ctx.fail('the audit agent needs a task');
    // The token the agent container will hold: read-only, every repository of the installation.
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(READ_PERMISSIONS));
    await ctx.writeRepoCatalog(tokenFile);
  },

  permissions() {
    return [{ action: 'shell', resource: '*git push*', effect: 'deny' }];
  },

  prompt(ctx) {
    return `Run context (automated, no human is watching):
- You are in ${ctx.settings.workspace}. _context/REPOS.md lists every repository of ${ctx.owner}.
- Clone what you need: git clone --depth 1 https://${ctx.settings.githubHost}/${ctx.owner}/<name>.git
- Write your report to _output/report.md. The run fails if it is missing.`;
  },

  async result(ctx) {
    const report = ctx.readOutputFile('report.md');
    if (!report?.trim()) return ctx.fail('the agent did not write _output/report.md');
    // The report is what the run made: forge keeps its content and attaches it to the ticket.
    return { result: { length: report.length }, artifacts: [{ type: 'data', name: 'Audit report', content: report }], message: 'report ready' };
  },
};

export default audit;
```

[agents/plan/agent.ts](../agents/plan/agent.ts) is the shortest built-in type and a good one to copy.

## Rules for hooks

- **Mint the narrowest token.** `prepare` is the only place a token can be created. Ask for
  the repositories and permissions this run needs and nothing more. `ctx.mintToken(permissions)`
  without a list means every repository of the installation; an empty list fails the run, so a
  list that was filtered down to nothing can never turn into access to everything.
- **Validate before you mint.** When the ticket decides which repositories get a token, check
  every entry first: the repository belongs to `ctx.owner`, the names match a strict pattern.
  A model named them. The same goes for a branch a run will push to: the code type takes a
  pull request's branch only when it is in that repository, is not the branch it merges into,
  and is one an agent run made. See `validateRepositories` in [agents/code/agent.ts](../agents/code/agent.ts).
- **Only one token reaches the agent.** `ctx.writeRunToken` hands a token to the agent
  container. For anything else use `ctx.withTempToken`, which removes the token's file and revokes
  the token on GitHub when it is done.
- **Check reality in `result`.** Ask GitHub and git what exists. Do not parse the model's final
  message. Return `status: 'incomplete'` when work was done but not delivered, and call
  `ctx.fail` when the output is unusable.
- **Hand over what the run made as artifacts.** When the run made something a person or a
  later run should read, such as a plan or a report, return it next to the result, with its
  content: `{ result, artifacts: [{ type: 'data', name: 'Audit report', content: report }] }`.
  The type is `plan`, `design`, `data`, `link` (a link's content is its address) or `image` (a data URL,
  with an `image` field that says what it shows), a name has at
  most 300 characters and a content at most 1 MB. The engine saves each one in forge and reports
  their ids as `result.artifacts`; forge attaches them to the ticket, and later runs get them as
  files. Build the name in the hook, not from the model's text: later agents read it.
- **Five names in the result belong to forge.** `repositories`, `artifacts`, `pull_requests`,
  `reviews` and `risk` have shapes forge fixes, and forge refuses a report whose item has any
  other field. Use them only in that shape ([forge-api.md](forge-api.md#the-report-that-ends-a-run)),
  and give your own data another name. Leave `artifacts` to the engine. The plan type also returns
  `parts` when its plan proposes tasks ([forge-api.md](forge-api.md#parts-the-tasks-a-plan-proposes)).
- **Succeed only with something the next agent can start from.** A run that succeeds moves the
  ticket to the next agent, whose `prepare` refuses a ticket it cannot use. So the plan type
  returns `incomplete` for a plan that changes no repository, and does not leave that for the
  code run to fail on.
- **Check against what the model cannot edit.** Files written with `ctx.writeMeta` in `prepare`
  are read-only in the agent container. Files in the workspace are not, and that includes each
  clone's `.git/config`: ask the GitHub API what was pushed, not the clone's remote.
- **Permission rules are a seat belt.** They stop the model wasting steps on things the token
  forbids anyway. The token is the control.

## Ship it

**In this repository.** Add the folder, add tests next to the existing ones in `test/`, open a
pull request. Tests run both containers locally against a fake OpenCode and mock servers; see
[test/plan.test.ts](../test/plan.test.ts).

**In your own image.** Keep private agent types out of this repository:

```dockerfile
FROM ghcr.io/grey-mother/agent/tags:v0.1.0
COPY agents/ /opt/agent/extra-agents/
ENV AGENT_TYPES_DIR=/opt/agent/extra-agents
```

Each folder in `AGENT_TYPES_DIR` is an agent type. The hooks file may be `agent.js`, `agent.mjs`
or `agent.ts` (Node runs TypeScript directly when it uses only erasable syntax, so there is
no build step). A type with the name of a built-in one replaces it. In the image, import the
engine's exports by path:

```ts
import { READ_PERMISSIONS } from '/opt/agent/src/index.js';
```

Then point the chart's `image.repository` at your image and start runs with your type's name.
The Job template works for every type as it is.
