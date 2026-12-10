# Architecture

One engine runs every agent type. A run is one Kubernetes Job whose pod has two containers.
The same six stages happen for every run.

## Life of a run

1. **A request arrives.** Something decides that an agent should run: a person with the
   launcher, or a controller that consumes a queue. The request names an agent type and,
   in a factory, the ticket it belongs to. A request for the plan agent also carries the task.
2. **The Job is created** from the template the Helm chart published
   ([job-template.md](job-template.md)). For a run started by hand, the task text goes into a
   ConfigMap named `<run-id>-input`.
3. **prepare gets the run ready.** It gets what the run starts from: the task and, for agent
   types that continue earlier work, the previous agent's output. Both come from the State API
   (forge, in Grey-Mother) when there is one, and from the input ConfigMap otherwise. It
   validates that output, mints the GitHub tokens this run needs, clones the repositories,
   copies the organization docs into the workspace, and exits.
4. **The agent container starts.** It installs the agent type's system prompt, skills and
   permission rules into OpenCode, checks that the LLM gateway answers and offers the model,
   and reports the run as `running` to the State API.
5. **OpenCode does the work.** It asks the model what to do, runs the tool the model picked,
   sends the result back, and repeats until the task is done or the timeout hits.
6. **The work is checked and reported.** A check written for the agent type looks at what
   really exists. The engine builds the [output document](output.md), prints it, and reports
   it to the State API, which ends the run there.

## The two containers

The split exists for one reason. The GitHub App private key can create a token for any
repository the App is installed on. It must never be in the same container as a model that runs
shell commands. So the key lives in a container that finishes before the model starts.

| | prepare (init container) | agent (main container) |
|---|---|---|
| Does | Gets the input, mints tokens, clones, exits | Runs OpenCode, checks the result, reports |
| Holds | The GitHub App private key | A 1-hour GitHub token for this run, and the LLM gateway key |
| Never has | The LLM gateway key. No model runs here | The GitHub App key. Any Kubernetes access |
| Talks to | GitHub, the State API | The LLM gateway, GitHub, the State API, public HTTPS |
| Default size | 0.25 CPU, up to 1 GiB | 1 CPU, up to 6 GiB, 45 minutes |

This is also why prepare, and not the agent container, gets the previous output: for the code
agent, the plan decides which repositories get a write token. prepare checks every entry before
it mints anything. A repository outside the organization, or an access level other than `read`
or `write`, stops the run with no token created.

## What the GitHub token allows

| Agent | Permissions | On which repositories | Reaches the agent container |
|---|---|---|---|
| plan | Read: code, pull requests, issues | Every repository the App is installed on | Yes |
| code | Write: code, pull requests, issues | Only the repositories the plan marks `write` | Yes |
| code, reference repositories | Read | The repositories the plan marks `read` | No. prepare clones them and deletes the token |
| review | Read code, write pull requests | The repositories of the pull requests under review | Yes |

Every token expires after one hour. That is GitHub's fixed lifetime for installation tokens,
and the reason the pod's deadline must stay under an hour.

## Volumes

| Mount | Kind | prepare | agent | Holds |
|---|---|---|---|---|
| `/workspace` | emptyDir | write | write | The clones, and `_context/`, `_input/`, `_output/` |
| `/meta` | emptyDir | write | read-only | The task, the validated input, the list of clones. The checks at the end read from here, so the model cannot edit what it is checked against |
| `/secrets/github` | emptyDir, in memory | write | read-only | The short-lived token. Never written to disk |
| `/secrets/github-app` | Secret | read-only | not mounted | The App ID, the owner name, the private key |
| `/out` | emptyDir | not mounted | write | OpenCode's events and log, `output.json` |
| `/config` | ConfigMap `agent-<type>`, optional | not mounted | read-only | Overrides: the system prompt, extra skills |
| `/context` | ConfigMap `org-context`, optional | read-only | not mounted | Organization docs |
| `/input` | ConfigMap `<run-id>-input`, optional | read-only | not mounted | For runs started by hand: the task and, without a State API, the previous output |

## What an agent is told

| Layer | What it is | Comes from |
|---|---|---|
| System prompt | The standing rules of one agent type: its role, how to work, the output it must write | `agents/<type>/system-prompt.md` in the image, or `agents.<type>.systemPrompt` in your Helm values |
| Skills | Step-by-step recipes for recurring jobs. The agent opens one only when the task calls for it, so it costs tokens only when used | `agents/<type>/skills/` in the image, plus `agents.<type>.skills` in your Helm values |
| Organization context | A catalog of your repositories, generated from GitHub at the start of each plan run, plus your own architecture notes and conventions | `context` in your Helm values |
| Run prompt | The task, plus the facts of this run: which repositories are cloned, the branch name, where to write the output | The agent type's `prompt` hook |

Each run loads only its own type's prompt and skills. The plan agent never sees coding skills.

## The harness

OpenCode runs headless: one command, no screen, no person. It starts, works and exits with a
code, which is the shape of a Kubernetes Job. It speaks the OpenAI-compatible API, so it is not
tied to one model vendor. Its version is pinned in the Dockerfile.

The engine writes OpenCode's config at system level (`/etc/opencode`), so that a config file
inside a cloned repository cannot loosen it. Rules for every agent type: no questions, no web
fetch or search, no `sudo`, no files outside the workspace except `/tmp` and the package cache.
Each agent type adds its own, for example no `gh pr merge` for the code agent.

These rules reduce accidents. They are not the security boundary: the engine and the model run
as the same user in the agent container, so that file is not protected from a model that sets
out to rewrite it. See [security.md](security.md).

## Source layout

```
src/prepare.ts, src/run.ts     entry points of the two containers
src/launch.ts                  the launcher
scripts/create-job.sh          the launcher's core with bash and kubectl only, for testing
src/engine/                    the shared engine
agents/<type>/agent.ts         the hooks of one agent type
agents/<type>/system-prompt.md its default standing instructions
chart/agent/                   the Helm chart, including the Job template
api/state-api.openapi.yaml     the State API contract
```
