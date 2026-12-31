# agent

Run AI coding agents as Kubernetes Jobs.

A task goes in. One Job runs. A plan, a set of draft pull requests, or a code review comes out.
Every agent type shares one engine, one image and one Job template, so a new agent is a folder
with a prompt and a few small hooks.

- **Two containers per run.** The first holds your GitHub App key, mints 1-hour tokens for this
  run only, clones the repositories and exits. The second runs the model and never sees that key.
- **Any model.** Agents call one OpenAI-compatible gateway ([LiteLLM](https://github.com/BerriAI/litellm))
  with a budget-limited key. Which model answers is a setting. With forge, a run can instead use
  the Claude plan of the person who created the ticket: see [On a person's AI plan](docs/forge-api.md#on-a-persons-ai-plan).
- **An existing harness.** The agent loop is [OpenCode](https://opencode.ai). This project adds
  credentials, limits and checks around it.
- **Checked results.** When the model stops, the engine looks at what really exists (are the
  pull requests on GitHub? does the plan name real repositories?) and does not rely on what the
  model says it did.

## Agent types

| Type | Starts from | GitHub token (1 hour) | Produces |
|---|---|---|---|
| `plan` | a task in plain words | read-only, every repository the App is installed on | a plan, and the list of repositories to change |
| `code` | a plan and its repositories | write, only the repositories the plan names | one draft pull request per changed repository |
| `review` | the pull requests of a code run | read code, comment on those pull requests | a review comment on each pull request, and a verdict |

Each run ends with one [output document](docs/output.md), the same shape for every type. What
the next agent needs from it (the repositories, the plan, the pull requests) reaches that agent
through forge, or straight from the document when you run without forge.

## How a run works

```
whoever starts runs ──▶ Job (from the published template)
                          │
                          ├─ prepare (init container)      holds: GitHub App key
                          │    get the run's instructions, mint tokens, clone, exit
                          │
                          └─ agent (main container)         holds: 1-hour GitHub token, gateway key,
                                                                     the plan's token for a run on an AI plan
                               report "running" ─▶ run OpenCode ─▶ check the result ─▶ save artifacts ─▶ report the output
```

"Whoever starts runs" is the launcher in this repository when you try things by hand, and your
own controller in a software factory. Both do the same thing: read the Job template the chart
published, fill in five values, create the Job. See [docs/job-template.md](docs/job-template.md).

A run gets its instructions from, and reports to, **the forge API**. One call
gives a run its task, its system prompt, its model and the ticket it works on; what a run made,
such as a plan, is saved there as an artifact. The calls are few and are written down here
([api/forge-api.openapi.yaml](api/forge-api.openapi.yaml), [docs/forge-api.md](docs/forge-api.md)).
The forge API is optional for a run. Without it, a run prints its output document in the pod log
and the launcher hands it to the next agent.

## Requirements

- A Kubernetes cluster with a CNI that enforces NetworkPolicy
- An OpenAI-compatible LLM gateway reachable from the cluster. The defaults assume LiteLLM in
  the namespace `litellm`. A run on a Claude plan does not use the gateway, but the Helm install
  still needs it: its Job template reads the gateway key from a Secret
- A GitHub organization (or user account) where you can create a GitHub App
- On your machine: `kubectl`, `helm`, and Node.js 26 or newer for the launcher

## Quick start

### 1. Create a GitHub App

Its private key is the only long-lived GitHub credential in the system.

1. Organization settings → Developer settings → GitHub Apps → New GitHub App.
   Uncheck Webhook → Active.
2. Repository permissions: **Contents**, **Pull requests** and **Issues**: Read and write.
   **Checks**, **Commit statuses** and **Actions**: Read-only.
   Upgrading an App you already have: add these three and accept them on the installation **before** the new
   image. GitHub refuses a token that asks for a permission the App lacks, so every code run would fail.
   Add **Workflows**: Read and write only if agents may change `.github/workflows/`.
3. Note the App ID and generate a private key (`.pem`).
4. Install the App on the organization. Agents can read every repository it is installed on,
   so install it only on repositories agents should see.

Protect your main branches with branch protection. A code agent's token can push to the
repositories of its run, and branch protection is what stops it from pushing to `main` or merging.

With forge, the App has to be on the bypass list of a rule that requires a review, or forge
cannot merge an approved ticket. That bypass covers the agents' tokens too, so GitHub then stops
an agent from pushing to `main` but no longer from merging its own pull request. The steps and
what they change are in
[grey-mother's README](https://github.com/Grey-Mother/grey-mother#letting-the-github-app-merge).

### 2. Create the namespace and its two Secrets

```bash
kubectl create namespace grey-mother

kubectl -n grey-mother create secret generic github-app \
  --from-literal=app-id=123456 \
  --from-literal=org=my-org \
  --from-file=private-key.pem=./my-app.private-key.pem

# A LiteLLM virtual key with a budget. Not a provider key.
kubectl -n grey-mother create secret generic litellm-agent-key \
  --from-literal=LLM_API_KEY=sk-...
```

### 3. Install the chart

```bash
helm install agent oci://ghcr.io/grey-mother/charts/agent \
  --namespace grey-mother \
  --set llm.baseUrl=http://litellm.litellm.svc:4000/v1 \
  --set llm.defaultModel=claude-opus-5-6
```

The chart installs no running workload. It publishes the Job template, your prompt overrides
and organization docs as ConfigMaps, and a NetworkPolicy for agent pods. All settings are in
[chart/agent/values.yaml](chart/agent/values.yaml).

To run from source instead of a release, build and push the image yourself and install the
chart from your clone:

```bash
docker build -t <your-registry>/agent:dev . && docker push <your-registry>/agent:dev
helm install agent ./chart/agent --namespace grey-mother \
  --set image.repository=<your-registry>/agent --set image.tag=dev \
  --set llm.defaultModel=claude-opus-5-6
```

A run on a Claude model (a name with "claude" in it) talks to the gateway over the Anthropic
Messages API, `<baseUrl>/messages`, when the gateway serves it, as LiteLLM does. Claude then gets
its own reasoning back on the next turn. Over the OpenAI-compatible API it does not, and reasons
again from the start between tool calls. A run checks the route when it starts and says which
API it uses, and why, on the `LLM API` line of its log. Every other model uses the
OpenAI-compatible API, also next to a Claude model in the same run. `llm.api` sets one of the two for all runs: use `openai` if your gateway,
or the provider behind it, refuses a request over the Anthropic Messages API
(see [chart/agent/values.yaml](chart/agent/values.yaml)).

Prompt caching is on by default for models with "claude" in their name. If your gateway offers
Claude under another name, turn it on with `llm.modelOptions`, or set `llm.api: anthropic` (see
[chart/agent/values.yaml](chart/agent/values.yaml)). To check that it works, look at
`cache_read_tokens` in a run's usage.

Two more settings of `llm.modelOptions` decide how long a run takes, and neither has a good
default behind a gateway:

- **The model's context size** (`limit`). OpenCode assumes 200,000 tokens for a gateway model.
  Near that size it replaces the conversation with a summary, and the agent reads the same files
  again. Set the model's real size when it is larger.
- **The reasoning level** (`settings.reasoningEffort`, for both APIs). OpenCode sends none, so the
  model's own default applies. When a run's log stands still for minutes between two tool calls,
  the model is reasoning: `reasoning_tokens` in the run's usage says how much.

These options apply to every model of a run, its subagents' too, so a `limit` must fit them all. The
reasoning level is the exception: in a run with subagents it is only the worker's default, and the
`effort` of forge's instructions wins over it. Do not write a level in `body`: it goes out with
every request of every model, and wins over forge's.

If your gateway is not LiteLLM in the namespace `litellm`, set `networkPolicy.llm` so agent pods
may reach it.

### 4. Run

```bash
git clone https://github.com/Grey-Mother/agent.git && cd agent

# Plan: investigate the organization's code, design the change, list the repositories
node src/launch.ts plan --task "Add the ability to create new user types. Audit everything they do."

# Code: implement that plan, open a draft pull request in every repository it lists
node src/launch.ts code --from <plan-run-id>

# Review: review those pull requests
node src/launch.ts review --from <code-run-id>
```

Review the plan before you run `code` on it: the plan names the repositories that get a write token.

Without a plan or a code run, name the targets yourself:

```bash
node src/launch.ts code --repo my-org/orders-service --context-repo my-org/shared-types \
  --task "Add GET /orders/:id/status."
node src/launch.ts review --pr https://github.com/my-org/orders-service/pull/12 \
  --task "Add GET /orders/:id/status."
```

`node src/launch.ts --help` lists all options. The launcher has no dependencies, so there is
nothing to install. Finished runs are kept for 24 hours:
`kubectl -n grey-mother get jobs`, `node src/launch.ts output <run-id>`.

## Make it yours

| You want to | Do this | Image build? |
|---|---|---|
| Change what an agent is told | With forge: change the agent's `system_prompt` in forge's pipeline file, which every run gets with its instructions. Without forge: set `agents.<type>.systemPrompt` in your Helm values | No |
| Add a skill (a recipe the agent opens when a task calls for it) | Set `agents.<type>.skills.<id>` | No |
| Connect an MCP server (extra tools for the agent) | Set `agents.<type>.mcpServers.<name>`, and pass its token from a Secret with `run.agent.extraEnv`. See the comments in [values.yaml](chart/agent/values.yaml). After the run, the `MCP calls:` line in the pod log says how often the agent used each server, and an `MCP warning:` line what went wrong with one. With forge, admins can also save servers there, which needs no chart change; **on the same name, forge's server wins** | No |
| Give agents your architecture notes and conventions | Set `context.<name>.md` | No |
| Work in more than one GitHub organization | Set `github.organizations` and create a GitHub App Secret per organization. See [Several GitHub organizations](#several-github-organizations) | No |
| Use another model | The default is `claude-opus-5-6`. With forge: set the `model` in forge's pipeline file, which wins. Each check and advisor can have its own `model` and `effort` there ([docs/forge-api.md](docs/forge-api.md#the-models-of-a-run)). Without, or when the pipeline names none: `--model`, or `llm.defaultModel` | No |
| Give agents another toolchain (Go, Python, a JDK ...) | Build an image `FROM ghcr.io/grey-mother/agent/tags:<version>` and set `image.repository` and `image.tag` | Yes |
| Add an agent type | Add `agents/<type>/` ([docs/agent-types.md](docs/agent-types.md)) | Yes |

The image ships default prompts for the three agent types. A run uses them only when forge
sends it no system prompt, which is every run without forge. Keep your own prompts, skills and
context docs in your own repository, next to your Helm values:

```bash
helm upgrade agent oci://ghcr.io/grey-mother/charts/agent -n grey-mother -f values.yaml \
  --set-file agents.code.systemPrompt=prompts/code.md \
  --set-file 'context.architecture\.md=docs/architecture.md'
```

The next run uses the new text. [examples/skills/](examples/skills/) has a skill to start from.

### Several GitHub organizations

One install can work in several GitHub organizations, each with its own GitHub App. A run
works in exactly one: the one its ticket belongs to in forge, or the one you name with `--org`.

1. Create a GitHub App in each organization, as in the quick start, and one Secret per
   organization, named `github-app-<login>` with the login in lower case:

   ```bash
   kubectl -n grey-mother create secret generic github-app-acme \
     --from-literal=app-id=123456 \
     --from-literal=org=Acme \
     --from-file=private-key.pem=./acme-app.private-key.pem
   ```

2. List the organizations, and set what each has of its own:

   ```yaml
   github:
     organizations: [acme, acme-labs]
   organizations:
     acme:
       context:
         architecture.md: |
           # How acme's services fit together ...
       agents:
         plan:
           mcpServers:
             acme-docs:
               type: remote
               url: https://mcp.acme.example/mcp
               headers: { Authorization: "Bearer {env:ACME_DOCS_TOKEN}" }
   ```

   `agents` and `context` at the top level are then for every organization, and those under
   `organizations.<login>` for that one alone. Where both name the same MCP server, skill or
   doc, a run gets its organization's. `acme-labs` above has nothing of its own.

3. Put the tokens of an organization's own MCP servers in the Secret `agent-env-<login>`, one
   key per environment variable. Only that organization's runs get them:

   ```bash
   kubectl -n grey-mother create secret generic agent-env-acme \
     --from-literal=ACME_DOCS_TOKEN=...
   ```

   Keep such a token out of `run.agent.extraEnv`, which every organization's runs get.

The Job template then has a fifth placeholder, `__GITHUB_ORG__`
([docs/job-template.md](docs/job-template.md)). Upgrade forge and forge-controller to versions
that know organizations before you set `github.organizations`: an older forge-controller stops
on the placeholder. A run stops before it mints any token when its ticket belongs to another
organization than the one it was started for, or when forge does not say which it belongs to.

## Limits and guardrails

- **GitHub access is the token, not the prompt.** The agent can read its own token; it has to,
  in order to push. What it can do is what the token allows, for one hour.
- **The App key never meets a model.** It exists only in the prepare container, which exits
  before the agent container starts.
- **Network.** Agent pods accept no inbound traffic. Outbound: the cluster's DNS servers, the
  LLM gateway, forge, and public HTTPS (GitHub, package registries). Other cluster
  services and the cloud metadata address are blocked.
- **Time and money.** OpenCode is stopped after 45 minutes and the pod after 55. Spend is capped
  by the gateway key's budget. A failed run is never retried automatically.
- **No root, no Kubernetes access.** uid 1000, all capabilities dropped, no service account token.

What this does not protect against, and what you must set up yourself, is in
[docs/security.md](docs/security.md). Read it before you run agents on code you care about.

## Documentation

- [docs/architecture.md](docs/architecture.md): the pod, the two containers, the life of a run
- [docs/output.md](docs/output.md): the output document and each agent type's result
- [docs/forge-api.md](docs/forge-api.md): the contract with the service runs get their instructions from and report to (forge)
- [docs/job-template.md](docs/job-template.md): the contract for whoever starts runs
- [docs/agent-types.md](docs/agent-types.md): adding an agent type
- [docs/screenshots.md](docs/screenshots.md): before and after screenshots of UI changes
- [docs/security.md](docs/security.md): the security model and its limits

## Local Development & Testing

```bash
nvm use
npm install
npm run build # compile all typescript code to plain javascript into the 'dist' folder
export ANTHROPIC_API_KEY=<your_anthropic_api_key>
dev-scripts/run-local.sh node ./dist/src/run.js # set up the local environment, then run the agent itself
```

The script starts LiteLLM locally, makes the run's folders under `/tmp/gm` and runs the command
with the run's variables. Your terminal stays as it is.

To keep the variables in your terminal and run the commands yourself, source the script. This
changes `HOME` in that terminal, so git and ssh stop working there until you run the teardown:

```bash
source dev-scripts/run-local.sh
node ./dist/src/run.js # this will run the agent itself OR
node ./dist/src/prepare.js # this will run the prepare process of the init container
```

Prepare gets what the run starts from, and then mints a GitHub token. For that step it needs
the GitHub App: put its `app-id`, `private-key.pem` and `org` files in a folder and set
`GM_GITHUB_APP_DIR` to it before you source the script. Without them prepare fails there and,
with forge, reports the run as failed.

When you finish developing, run the `teardown` command so your terminal returns to normal:

```bash
source dev-scripts/run-local.sh teardown # this will return the HOME directory back to the original
```

To test a run against a real forge, start one locally. The script runs forge in Docker with
its own Postgres and Kafka, and prints how to submit a ticket and which variables point the
agent at it:

```bash
dev-scripts/deploy-forge-api.sh               # start Postgres, Kafka and forge on http://localhost:3000
FORGE_VERSION=<tag> dev-scripts/deploy-forge-api.sh  # a forge release, such as v1.3.0; the default is main, its newest build
dev-scripts/deploy-forge-api.sh logs          # follow forge's log
dev-scripts/deploy-forge-api.sh stop          # stop everything and remove the database
```

The default is forge's `main` because the agent needs the API no forge release has yet: the
run's instructions, and artifacts that hold their content.

Then submit a ticket. Forge creates its first run, a plan run, and the script prints both IDs
as `TICKET_ID` and `RUN_ID`; with `eval` they are set in your terminal, where
`dev-scripts/run-local.sh` picks them up:

```bash
export FORGE_API_URL=http://localhost:3000
eval "$(dev-scripts/create-ticket.sh)"                # the title comes from GM_TASK
source dev-scripts/run-local.sh
node ./dist/src/prepare.js                            # gets the run's instructions from the local forge
node ./dist/src/run.js                                # the run reports to the local forge
```

Forge starts without a GitHub App unless you give it one; the top of the script says how.

See [CONTRIBUTING.md](CONTRIBUTING.md).

### Starting a test run with kubectl only

[scripts/create-job.sh](scripts/create-job.sh) starts a run the way a controller would: it reads
the Job template from the ConfigMap `agent-job-template`, fills in its placeholders and
creates the Job. It needs only bash and `kubectl`, so it also tests a cluster where the chart is
installed without Node.js on your machine.

```bash
scripts/create-job.sh plan --task "Add GET /orders/:id/status." --context my-test-cluster
scripts/create-job.sh code --from <plan-run-id> --context my-test-cluster
scripts/create-job.sh review --from <code-run-id> --context my-test-cluster
```

It prints the context and namespace it uses before it creates anything. Without `--context` it
uses kubectl's current context. `--dry-run` prints the Job and creates nothing;
`scripts/create-job.sh --help` lists all options.

### Publishing a release candidate

To try a branch on a real cluster before it is released, publish it as a release candidate.
A tag of the form `vX.Y.Z-rc.N` makes the [release workflow](.github/workflows/release.yml)
build and publish the image and the chart with that version. You need write access to this
repository to push a tag.

1. Commit your work and push the branch. The workflow builds exactly the commit the tag points at.

   ```bash
   git push
   ```

2. Tag that commit and push the tag. Use the version you are working towards, and raise the
   number after `rc.` for every new candidate.

   ```bash
   git tag v0.2.0-rc.1
   git push origin v0.2.0-rc.1
   ```

3. Wait for the **Release** run in the repository's Actions tab. It runs the tests, then
   publishes:
   - the image `ghcr.io/grey-mother/agent/tags:v0.2.0-rc.1`
   - the chart `oci://ghcr.io/grey-mother/charts/agent`, version `0.2.0-rc.1`, whose Job
     template names that image

4. Install it on your test cluster. Give the version explicitly; Helm skips pre-release
   versions otherwise.

   ```bash
   helm upgrade --install agent oci://ghcr.io/grey-mother/charts/agent --version 0.2.0-rc.1 \
     --namespace grey-mother -f values.yaml
   ```

A tag that is not `vX.Y.Z-<pre-release>` publishes nothing: a plain tag `vX.Y.Z` pushed by hand
is ignored, because releases are made by the workflow below.

### Publishing a release

A release is made by the [release:tag workflow](.github/workflows/release-tag.yml). An admin of
this repository starts it; everything after that is automatic.

1. Start it, from `main`: in the repository's Actions tab choose **release:tag**, then
   **Run workflow**. Or from a terminal:

   ```bash
   gh workflow run release-tag.yml --ref main
   ```

2. The workflow then:
   - works out the next version from the commit messages on `main` since the previous release
     (see below)
   - writes that version into `package.json`, `package-lock.json` and
     `chart/agent/Chart.yaml`, and pushes the commit `chore(release): vX.Y.Z` to `main`
   - runs the tests on that commit
   - publishes the image `ghcr.io/grey-mother/agent/tags:vX.Y.Z` and the chart
     `oci://ghcr.io/grey-mother/charts/agent`, version `X.Y.Z`, whose Job template names that
     image
   - creates the tag `vX.Y.Z` on that commit, and the GitHub release with generated notes
   - starts the workflow in [grey-mother](https://github.com/Grey-Mother/grey-mother) that opens
     a pull request to take the release into its chart

**The version comes from the commit messages.** If any commit since the previous release
starts with `feat:` or `feat(scope):`, the release is the next minor version (`0.1.3` becomes
`0.2.0`). Otherwise, whatever the messages say, it is the next patch version (`0.1.3` becomes
`0.1.4`). Major versions are not raised automatically. To see what the next release would be
without making it, run `scripts/next-version.sh` on an up-to-date `main`.

The workflow refuses to run for anyone who is not an admin, from any branch other than `main`,
and when there is no commit since the previous release. The tag is created last, so a tag
`vX.Y.Z` always means a published release. If a job fails, fix the cause and choose
**Re-run failed jobs** on the same run: it keeps the version and the commit.

#### One-time setup

`main` takes only pull requests, and the workflow has to push its version commit there. It
pushes with a deploy key that is allowed to bypass the rule. An admin sets this up once:

1. Create an SSH key pair without a passphrase: `ssh-keygen -t ed25519 -N "" -f release-key`.
2. Add `release-key.pub` to the repository as a deploy key with write access
   (Settings, Deploy keys).
3. Create an environment named `release` (Settings, Environments), limit its deployment
   branches to `main`, and add the content of `release-key` as its secret
   `RELEASE_DEPLOY_KEY`. Then delete both files.
4. In the ruleset for `main` (Settings, Rules), add **Deploy keys** to the bypass list.

Only a workflow run on `main` can read the key, and a workflow on `main` changes only through
a reviewed pull request. Keep it the only deploy key with write access: the bypass covers every
deploy key of the repository.

## License

[Apache-2.0](LICENSE)
