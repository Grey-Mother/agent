# The agent image, the same for every agent type and for both containers of a run:
# the engine + OpenCode + git + gh + a Node.js toolchain.
#
#   docker build -t agent:dev .
#
# Agents that work on other stacks need their tools too. Build your own image on top of this
# one (FROM ghcr.io/grey-mother/agent/tags:<version>, install Go, Python, a JDK ...) and point the
# chart's image.repository at it.

FROM node:26-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/ scripts/
COPY src/ src/
COPY agents/ agents/
RUN npm run build

FROM node:26-bookworm-slim

# The OpenCode release the engine is tested with. v2 is published as @opencode/cli
# (the old "opencode-ai" package is v1).
ARG OPENCODE_VERSION=2.4.6

# git + gh for clone, push and pull requests; ripgrep for code search; build tools for native npm modules.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ca-certificates curl jq ripgrep python3 make g++ openssh-client \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# Corepack gives agents pnpm and yarn for repositories that use them. Node no longer ships it.
ARG COREPACK_VERSION=0.37.0

# npm runs a package's install scripts only when told to; OpenCode's postinstall sets up its binary.
RUN npm install -g --allow-scripts=@opencode/cli @opencode/cli@${OPENCODE_VERSION} corepack@${COREPACK_VERSION} \
 && opencode --version \
 && corepack enable

# /opt/agent/src = the engine. /opt/agent/agents/<type> = hooks, system prompt and skills of
# each agent type. The engine has no npm dependencies, so there is no node_modules to copy.
COPY --from=build /build/dist/ /opt/agent/
COPY package.json /opt/agent/package.json

# /etc/opencode is where the engine writes OpenCode's config when the agent container starts,
# so uid 1000 owns it. The model runs as that same user: the folder is out of reach of a config
# file in a cloned repository, not of the model itself (see docs/security.md).
#
# The pod's volumes are owned by root with group 1000, while the containers run as uid 1000:
# git would refuse a repository directly in /workspace as "dubious ownership". Repositories are
# cloned into /workspace/<name> (owned by uid 1000), so this only matters if something runs git
# in /workspace itself.
RUN git config --system --add safe.directory /workspace \
 && mkdir -p /workspace /out /etc/opencode \
 && chown node:node /workspace /out /etc/opencode

# The node image's built-in non-root user (uid 1000).
USER node
ENV HOME=/home/node \
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1
WORKDIR /workspace
