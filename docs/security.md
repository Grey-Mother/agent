# Security model

An agent is a model that runs shell commands, reads code it did not write, and holds
credentials. This page says what limits it, and what does not.

## The controls

**The GitHub App key never meets a model.** It is mounted only in the prepare container, an
init container that exits before the agent container starts. The two containers share no
process, and the key's volume is not mounted in the second one.

**What the agent can do on GitHub is what its token allows.** The token is created for one
run: only the repositories that run needs, only the permissions its agent type needs, for one
hour. It sits on a memory-backed volume and is never written to disk. It is passed to git
through a credential helper that answers only for your GitHub host, so it is not stored in
`.git/config` or in a remote URL.

**Model-written input is validated before it becomes access.** The plan decides which
repositories the code agent may write to. prepare checks every entry before it mints anything:
the repository must belong to your organization and match a strict name pattern. The same holds
for the pull requests a review run is given.

**The network is closed.** Agent pods accept no inbound traffic. Outbound they reach the
cluster's DNS servers on port 53, the LLM gateway, forge, and public HTTPS. Private
address ranges and the cloud metadata address are excluded, so an agent cannot call other
services in your cluster or fetch node credentials. This needs a CNI that enforces
NetworkPolicy. Where DNS runs is the chart value `networkPolicy.dns.to`; the default matches
CoreDNS and kube-dns in `kube-system`.

**The pod has no privileges.** It runs as uid 1000 with all Linux capabilities dropped, no
privilege escalation, the default seccomp profile, and no Kubernetes service account token.

**Runs end.** OpenCode is stopped after 45 minutes and the pod after 55, before the tokens
expire. A failed run is never retried automatically. Spend is capped by the budget of the LLM
gateway key, which is a virtual key: provider keys stay in the gateway.

**The model's commands do not get the token of an AI plan.** A run on a person's Claude plan holds
that person's token. The pod gets it from forge with the run code, which opens only its own run's
token and stops working when the run reports `running`, before the model starts. The token is only
in the memory and the environment of the engine's child, OpenCode, and of the Claude Code it starts.
OpenCode runs commands through `shell/bash`, which removes the token first, and the engine's own git
commands never get it, as the model can make git run a command. OpenCode's tool `execute`
runs the model's code inside OpenCode itself, so a run on a plan does not have it, nor the tools for
automations, which can run the same code.

**MCP tokens saved in forge stay out of files and commands.** The pod gets them with the MCP code,
which opens only its own run's servers and stops working when the run reports `running`. Each token is
only in OpenCode's environment, as `FORGE_MCP_TOKEN_<n>`: OpenCode's config names the variable, and
`shell/bash` removes it from the model's commands. The engine's own git never gets it.

**Known secrets are hidden in what leaves the pod.** The engine replaces each secret it knows with
`[token]` in what OpenCode prints, in the pod log, in the events and artifacts it sends forge and in its report.
It knows the GitHub token, the LLM gateway key, the token of an AI plan, the run code, the MCP code, the
tokens of the MCP servers saved in forge, and the value of every variable that `mcp.json` names as
`{env:NAME}`. A value under 8 characters is not hidden, as
ordinary words would go with it. For the same reason, write only secrets as `{env:NAME}`.
When the engine commits the unfinished work of a run that stopped, it leaves out each file whose
content holds one of these secrets, and logs only the file's name.

The same goes for a screenshot, before the engine puts it in a pull request.

**Screenshots show made-up data.** The build agent answers every API call of the app itself. That is an
instruction to the model, and the engine cannot read what a picture shows: see [screenshots.md](screenshots.md).

**Results are checked, not believed.** After the model stops, the engine asks GitHub and git
what exists. Unpublished work makes a run `incomplete`, whatever the model's final message says.

## What this does not protect against

- **The agent can read its own GitHub token.** It has to, in order to push. The limit is what
  that token can do and for how long.
- **A code token can push to any branch of its repositories, and merge.** Nothing in this
  project stops that. **Branch protection on your repositories is a requirement**: require
  pull requests and reviews on the branches you care about.
- **The engine pushes unfinished work.** When a code run stops, the engine commits everything the
  clone's `.gitignore` does not exclude and pushes it to the run's branch, unreviewed. It leaves out
  the files that hold a secret it knows, as written. This does not cover the commits the model made
  itself, which are pushed as they are, nor a secret the engine does not know, such as a password
  found in a repository, or one that is encoded. Such a secret is then on GitHub, for everyone who
  can read the repository. Work that changes `.github/workflows/` is refused by GitHub as a whole.
- **A screenshot in a public pull request is public for good.** Its commit stays on GitHub after the branch
  no longer has the file. The engine finds a secret in a file's bytes, not in its pixels.
- **Earlier work can steer the next build.** A build reads the commits an earlier one left on
  `agent/<ticket-id>`. Whoever can push to that branch can put text or code there. The prompt
  says to check it against the plan and to run the tests, which is advice and not a boundary.
  A `Passed:` line in a commit can make the build skip a check, and nothing proves who wrote it.
  So the prompt says to always run the checks for security problems and silent failures again,
  whatever such a line says. That is advice to the model too.
- **OpenCode's permission rules are a seat belt.** The rules that deny force-push, merge and
  `sudo` reduce accidents. A model that wants to get around a pattern match on a shell command
  can. Do not count them as a boundary.
- **Prompt injection.** The plan agent reads all code the App is installed on, and text inside
  a repository, an issue or a pull request can try to steer any agent. So can a page behind an
  artifact attached to the ticket, by a person or by an earlier run: the agent is told where it
  is and may open it. An agent that is steered can use everything its token and its network
  access allow. Install the App only on repositories agents should read, and keep secrets out
  of repositories.
- **Data can leave over HTTPS.** Agents need the internet on port 443 for GitHub and package
  registries, and the network policy cannot tell those from any other site. A steered agent
  could send code it can read to another server. If that matters to you, disable
  `networkPolicy.publicHttps` and allow only an egress proxy with an allowlist
  (`networkPolicy.extraEgress`).
- **Installing dependencies runs their code.** `npm ci` in a repository executes that
  repository's install scripts inside the agent container, with the agent's token within reach.
- **The agent container can read the LLM gateway key.** That is why the gateway key should be
  a budget-limited virtual key.
- **The agent container can read the tokens of its MCP servers.** They are environment
  variables, and every agent type gets them, including the types that do not use the server. A
  steered agent could read or send out everything such a token gives access to. Use a read-only
  token limited to the data agents need. What a server returns is also text that can steer the
  agent.
- **The model can still reach a token of an MCP server saved in forge.** OpenCode holds it in its
  environment, and a command written to read the environment of other processes finds it, as with the
  tokens of the Helm values. A server can also echo it. Save **read-only tokens with a narrow scope**.
- **The MCP code opens its run's tokens until the run starts.** It is in the Job's spec, like the run
  code.
- **A command can still find the token of an AI plan.** It runs as the same user as OpenCode, so a
  command written to read the environment of other processes finds the token, and can send it out
  over HTTPS. A leaked token works until its owner revokes it, or for a year.
- **The run code opens the token until the run starts.** It is in the Job's spec. Someone who can
  read Jobs in the namespace, or forge's requests for runs, and can reach forge could use it in that
  time.
- **With several organizations, `run.agent.extraEnv` reaches every organization's runs.** A
  token there for one organization's MCP server would let a run on another organization's code
  read what that server serves. Put such a token in the organization's own Secret,
  `agent-env-<organization>`, and its server under `organizations.<organization>.agents`: only
  that organization's runs then get either. The agent pods of every organization still share
  one NetworkPolicy, so a run of another organization can reach the server's address; without
  the token it gets nothing from it.
- **A local MCP server gets every credential in the agent container.** A server with
  `type: local` is a command OpenCode starts next to itself, and it inherits OpenCode's
  environment: the GitHub token, the LLM gateway key, the tokens of all other MCP servers, those
  saved in forge too, and, on an AI plan, the plan's token. `shell/bash` does not stand between them.
  Prefer remote servers. Run a local one only from a package you trust, pinned to a version.
- **Why a tool call failed is printed in the pod log.** The first 300 characters of the error
  text, for every tool and not only MCP ones, and with them what OpenCode logged about an MCP
  server that did not connect. Only the secrets the engine knows are hidden, and only as they are
  written: an error that quotes a password found in a repository, or a token in base64, puts it in the
  log. So give the pod logs of the agents' namespace the same care as its Secrets.
- **The events of a run can hold what a command's first line holds.** The engine sends forge the
  agent's sentences, the files it names and the first line of each command, and never the content of a
  file or a command's output. But a command can carry a password or a piece of text in its first line,
  and only the secrets the engine knows are hidden. Everyone who can sign in to forge can read them.
- **The agent container can call forge.** It has to, to report on its run, and forge asks for
  no credential on those calls. A steered agent could report on another run, add lines to its log, or call anything
  else forge serves on that port. Do not expose forge outside the cluster, and keep other pods
  away from it with a network policy of its own.
- **A review is an opinion.** The review agent only comments, and its verdict is advice. Keep a
  human approval on pull requests that agents write.

## What you must set up

1. Branch protection on every repository agents may write to.
2. The GitHub App installed only on repositories agents should read.
3. A virtual key with a budget in your LLM gateway. Rotate it if it leaks.
4. A CNI that enforces NetworkPolicy. Check that a pod in the agents' namespace cannot reach
   another service in your cluster, and that it can still resolve names: if your cluster's DNS
   is not CoreDNS or kube-dns in `kube-system` (NodeLocal DNSCache, OpenShift), set
   `networkPolicy.dns.to`.
5. A namespace used for agent runs only, where few people can read Secrets.

## Reporting a vulnerability

See [../SECURITY.md](../SECURITY.md).
