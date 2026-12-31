# Architecture

One engine runs every agent type. A run is one Kubernetes Job whose pod has two containers.
The same six stages happen for every run.

## Life of a run

1. **A request arrives.** Something decides that an agent should run: a person with the
   launcher, or a controller that consumes a queue. The request names an agent type and,
   in a factory, the ticket it belongs to. A request made by hand also carries the task.
2. **The Job is created** from the template the Helm chart published
   ([job-template.md](job-template.md)). For a run started by hand, the task text goes into a
   ConfigMap named `<run-id>-input`.
3. **prepare gets the run ready.** It gets what the run starts from: the task, the system
   prompt, the models and efforts of the worker and its subagents, and the ticket the work is for,
   with its repositories, pull requests and artifacts. All of it comes from forge in one call, the run's instructions, when there is a
   forge, and from the input ConfigMap otherwise. It writes the ticket's artifacts to files,
   validates the repositories and pull requests, mints the GitHub tokens this run needs, clones
   the repositories, copies the organization docs into the workspace, and exits.
4. **The agent container starts.** It installs the system prompt, the agent type's skills and
   permission rules into OpenCode, registers each model and subagent of the run, checks that the
   LLM gateway answers and offers every one of those models, and reports the run as `running` to forge. A run with a run code swaps it for the token
   of the ticket creator's AI plan instead, and never calls the gateway.
5. **OpenCode does the work.** It asks the model what to do, runs the tool the model picked,
   sends the result back, and repeats until the task is done or the timeout hits. Every few seconds
   the engine sends forge [what the agent did](forge-api.md#the-events-of-a-run). When an AI plan
   cannot pay, the run fails and says why, and forge starts a new run on the gateway.
6. **The work is checked and reported.** When the run stopped or left work undelivered, the engine
   first [saves that work](#a-build-that-stops). A check written for the agent type looks at what
   really exists. The engine saves what the run made (a plan, for example) in forge as
   artifacts, builds the [output document](output.md), prints it, and reports it to forge,
   which ends the run there. Before the check, a code run's
   [screenshots of a UI change](screenshots.md) go into its pull request.

## A build that stops

A code run works on the branch `agent/<ticket-id>`, so the ticket's next build finds it by its
name alone.

- **The model pushes early**: once the code is written, before the checks, and again at the end.
  It keeps a status in the bodies of its commits: what is done and what is left and, when its
  prompt gives it checks, what they found.
- **The engine is the safety net.** When a run times out, fails or leaves work without a pull
  request, the engine commits what is left as `chore: unfinished work of a build that stopped`
  and pushes the branch, within 60 seconds (`SAVE_TIMEOUT`), without force and without the repository's git hooks.
  A push that fails is a warning in the log, and the run keeps its own error. An AI plan's token
  is not in the environment of these git commands. A merge that still has conflicts is aborted and
  not saved, and a file that holds a secret the engine knows is left out; the log names both. When such a file is
  part of a merge that was not committed yet, nothing uncommitted is saved.
- **SIGTERM saves too**, whatever the cause: a stop, the Job's deadline or a node drain. The engine
  stops OpenCode (SIGKILL after 30 seconds), saves in the same way, sends forge one `failed` report
  with the error `terminated` and the usage so far, and exits with 1. It opens no pull request and
  always exits within 98 seconds; the pod gets 120. Plan and review runs have nothing to save. Only
  a pod killed without warning (out of memory, node lost) keeps just what the model pushed.
- **The next build continues.** For each repository, prepare starts the clone from that branch when
  GitHub has it, and from the default branch otherwise. The run's prompt then lists the
  earlier commits and says to compare them with the current plan and do only what is missing.
  A fix run whose branch ends with unfinished work is told to finish or remove it.
- **Merged or closed work does not come back.** When the branch has pull requests and none is open,
  the build starts from the default branch on `agent/<run-id>`. If that build stops, its work is
  pushed there, but the next build does not continue from it.

A run with `BRANCH` set works on that branch and continues nothing. When the pod itself is
killed, only what the model pushed is kept.

## The two containers

The split exists for one reason. The GitHub App private key can create a token for any
repository the App is installed on. It must never be in the same container as a model that runs
shell commands. So the key lives in a container that finishes before the model starts.

| | prepare (init container) | agent (main container) |
|---|---|---|
| Does | Gets the instructions, mints tokens, clones, exits | Runs OpenCode, checks the result, saves artifacts, reports |
| Holds | The GitHub App private key | A 1-hour GitHub token for this run, the LLM gateway key and, for a run on an AI plan, the plan's token |
| Never has | The LLM gateway key. No model runs here | The GitHub App key. Any Kubernetes access |
| Talks to | GitHub, forge | The LLM gateway or Claude, GitHub, forge, public HTTPS |
| Default size | 0.25 CPU, up to 1 GiB | 1 CPU, up to 6 GiB, 45 minutes |

This is also why prepare, and not the agent container, gets the instructions: for the code
agent, the ticket's repositories decide which ones get a write token, and a plan run named
them. prepare checks every entry before it mints anything. A repository outside the
organization, or a pull request that is not in one of the ticket's repositories, stops the run
with no token created.

## What the GitHub token allows

| Agent | Permissions | On which repositories | Reaches the agent container |
|---|---|---|---|
| plan | Read: code, pull requests, issues | Every repository the App is installed on | Yes |
| code | Write: code, pull requests, issues. Read: checks, commit statuses, and Actions runs with their logs | Only the ticket's repositories, which its plan run named. In a fix run, only those with a pull request still open on GitHub | Yes |
| code, reference repositories | Read | In a fix run, the ticket's other repositories. By hand, the ones named with `--context-repo` | No. prepare clones them and deletes the token |
| code, before a fix run | Read: pull requests | The repositories of the ticket's pull requests that are not merged, to ask GitHub which are still open | No. prepare asks, then revokes the token |
| review | Read code, write pull requests | The repositories of the pull requests under review | Yes |

Every token expires after one hour. That is GitHub's fixed lifetime for installation tokens,
and the reason the pod's deadline must stay under an hour.

## Volumes

| Mount | Kind | prepare | agent | Holds |
|---|---|---|---|---|
| `/workspace` | emptyDir | write | write | The clones, and `_context/`, `_input/`, `_output/` |
| `/meta` | emptyDir | write | read-only | The task, the ticket, forge's system prompt, models and efforts, the list of clones. The checks at the end read from here, so the model cannot edit what it is checked against |
| `/secrets/github` | emptyDir, in memory | write | read-only | The short-lived token. Never written to disk |
| `/secrets/github-app` | Secret `github-app`, or `github-app-<organization>` | read-only | not mounted | The App ID, the owner name, the private key |
| `/out` | emptyDir | not mounted | write | OpenCode's events and log, `output.json` |
| `/config` | ConfigMap `agent-<type>`, or `agent-<type>.<organization>`; optional | not mounted | read-only | Extra skills, MCP servers, and a system prompt for runs that get none from forge |
| `/context` | ConfigMap `org-context`, or `org-context-<organization>`; optional | read-only | not mounted | Organization docs |
| `/input` | ConfigMap `<run-id>-input`, optional | read-only | not mounted | For runs started by hand: the task and, without forge, the previous run's output |

### Several GitHub organizations

With `github.organizations` set in the chart, each organization has its own GitHub App, and
its own docs, MCP servers and skills when you set them (`organizations.<organization>` in the
values). The chart then makes one ConfigMap per agent type and organization, with what is for
every organization and what is for that one already put together, and the Job template names
everything of an organization after it (the second name in each row above). Whoever starts a
run fills in the organization, so a run mounts only its own organization's Secret and
ConfigMaps. The agent container also gets the keys of the Secret `agent-env-<organization>` as
environment variables, when the organization has one: the tokens of its own MCP servers.

Prepare then checks twice, before any token is minted. The mounted Secret must be the one of
the organization the run was started for: its key `org`, when it has one, must name it. And
the ticket forge describes must belong to that organization: a ticket that names none fails
too. A run that fails either check stops and is reported to forge as failed.

## What an agent is told

| Layer | What it is | Comes from |
|---|---|---|
| System prompt | Who the agent is: its role, how to work, the output it must write, and the checks and advisors it starts as subagents | Forge, with the run's instructions: the ticket's pipeline words it. A run that gets none from forge uses `agents.<type>.systemPrompt` in your Helm values, or else `agents/<type>/system-prompt.md` in the image |
| Skills | Step-by-step recipes for recurring jobs. The agent opens one only when the task calls for it, so it costs tokens only when used | `agents/<type>/skills/` in the image, plus `agents.<type>.skills` in your Helm values |
| Organization context | A catalog of your repositories, generated from GitHub at the start of each plan run, plus your own architecture notes and conventions | `context` in your Helm values |
| Run prompt | The task, plus the facts of this run: which repositories are cloned, the branch name, the work of an earlier build it starts from, where to write the output, where the ticket's artifacts are. Last, the request to say in one sentence what each new step is | The task from forge (or the request); the facts from the agent type's `prompt` hook; the request from the engine |

Each run loads only its own prompt and its own type's skills. The plan agent never sees coding skills.

## The harness

OpenCode runs headless: one command, no screen, no person. It starts, works and exits with a
code, which is the shape of a Kubernetes Job. It speaks the OpenAI-compatible API, so it is not
tied to one model vendor, and the Anthropic Messages API for Claude models where the gateway
serves it (`llm.api`). One run can use both, as each model has its own API. Its version is pinned
in the Dockerfile.

The worker can start subagents, each on [its own model and effort](forge-api.md#the-models-of-a-run).
OpenCode knows an effort only as a variant of a model, and starts a subagent whose variant it does
not know on the worker's model and effort, without an error. So the engine defines every variant a
run uses, and `test/real-opencode.test.ts` checks what the pinned version really sends.

For a run on an AI plan, OpenCode's built-in provider `claude-agent` starts Claude Code, which is
in the image too and calls Claude with the plan's token. OpenCode still runs the tools. Only the text
of the error tells a refused token from a reached limit, so `src/engine/ai-plan.ts` knows Claude
Code's own words. Its version is pinned; try those texts again before you raise it.

On a plan, OpenCode runs the model's commands in `shell/bash`, a script that removes the plan's token and
starts the normal shell.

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
agents/<type>/system-prompt.md its standing instructions for a run that gets none from forge
shell/bash                     the shell of the model's commands
chart/agent/                   the Helm chart, including the Job template
api/forge-api.openapi.yaml     forge contract
```
