# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Set up

You need Node.js 26 or newer and git. Docker and Helm are needed only when you change the
image or the chart.

```bash
npm ci
npm run typecheck
npm test
```

The tests run both containers of a run on your machine. A fake OpenCode binary
(`test/fixtures/fake-opencode.mjs`) plays the model, and small HTTP servers play GitHub, the
LLM gateway and forge. No cluster, no keys and no network are needed.

`test/real-opencode.test.ts` starts the real OpenCode against a fake gateway, to check which model
and effort each agent's requests have. It needs the version the Dockerfile pins and is skipped when
that is not installed; in CI it fails instead. To install it:

```bash
version="$(sed -n 's/^ARG OPENCODE_VERSION=//p' Dockerfile)"
npm install -g --allow-scripts=@opencode/cli "@opencode/cli@$version"
```

## How the code is organized

- `src/engine/` is the shared engine. It has **no npm dependencies**, on purpose: the prepare
  container holds a GitHub App private key, and every dependency is code that runs next to it.
  Please keep it that way. Node's standard library has `fetch`, `crypto` and a test runner.
- `agents/<type>/` is one agent type. See [docs/agent-types.md](docs/agent-types.md).
- `chart/agent/` is the Helm chart. `templates/_job.tpl` is the Job template.
- Source files are TypeScript that Node runs directly, so use only erasable syntax (no enums,
  no parameter properties) and write imports with the `.ts` extension. `npm run typecheck`
  catches both.

## Pull requests

- Add or update tests for the behaviour you change.
- Changes to what a token can do, to input validation or to the pod's security settings need a
  test that shows the unsafe case is refused, and an update to [docs/security.md](docs/security.md)
  if the model changes.
- Changes to the output document, the calls to forge or the Job template placeholders are changes
  to a contract other systems rely on. Say so in the pull request, and update
  `api/forge-api.openapi.yaml` and the docs with the code.
- Before you push: `npm run typecheck && npm test`, and `helm lint chart/agent` if you touched the chart.

## Changing a default prompt

The prompts in `agents/<type>/system-prompt.md` are the defaults everyone gets. Keep them free
of one company's conventions, languages and tools; those belong in a deployment's own Helm
values. When you change a prompt, describe in the pull request what you ran and how the
agent's behaviour changed.

## Releases

A release publishes the image `ghcr.io/grey-mother/agent/tags:vX.Y.Z` and the chart with
version `X.Y.Z`, so a chart release always names the image built from the same commit.

An admin makes a release by starting the `release:tag` workflow. It takes the version from the
commit messages since the previous release: a message that starts with `feat:` gives the next
minor version, anything else the next patch version. So start the message of a commit that adds
a feature with `feat:`, and with a squash merge give the pull request that title. The details
are in the README, under [Publishing a release](README.md#publishing-a-release).

To test a branch on a real cluster before a release, publish a release candidate: a tag such
as `v0.2.0-rc.1`. Anyone with write access can push one. The steps are in the README, under
[Publishing a release candidate](README.md#publishing-a-release-candidate).

## License

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
