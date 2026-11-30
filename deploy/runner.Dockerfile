# syntax=docker/dockerfile:1.7
#
# The agent runner's sandbox (docs/agents.md "Sandbox"): `vgate runner serve --image <this>` runs BOTH the agent and
# the deterministic re-check (`vgate runner check`, which runs `vgate up`, `vgate gate`, `vgate down` and the agent's
# tests) in containers of this image. A container sees the checkout it works on and a fresh staging directory, nothing
# else: never the runner's key, never a judge secret. The host runner reads back only regular files from the staging
# directory, then signs and pushes.
#
# It is ci/Dockerfile's judge plus what a job needs: Playwright's browsers (UI services), and the agent harnesses
# (Claude Code, Codex) so the agent can run in it too. Add the harness your runner uses if it is not here.
#
#   docker build -f deploy/runner.Dockerfile -t vgate-runner:dev .
#   vgate runner serve --harness claude --image vgate-runner:dev
#
# Limits: a service whose stack is a declared Docker environment (docs/environments.md) needs a Docker daemon inside
# the container; this image carries the docker CLI but the runner mounts no socket (that would hand the code under test
# the host). Such services are re-checked only with DOCKER_HOST pointing at a dedicated, disposable daemon.

ARG NODE_IMAGE=node:22.22.0-bookworm-slim
ARG BUN_IMAGE=oven/bun:1.4.4-debian
ARG DOCKER_CLI_IMAGE=docker:29.0.0-cli
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.7.6

FROM ${BUN_IMAGE} AS bun
FROM ${DOCKER_CLI_IMAGE} AS dockercli
FROM ${UV_IMAGE} AS uv

FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
WORKDIR /opt/vgate
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
ARG TARGETARCH
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY . .
RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) target=bun-linux-x64 ;; \
      arm64) target=bun-linux-arm64 ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && bun cli/build.ts --target "$target" \
 && mv "dist/vgate-${target#bun-}" dist/vgate

FROM ${NODE_IMAGE} AS runtime
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
# Exact versions, each published at least 14 days before it was pinned (npm view <pkg> time): a fresh release has not
# had time to be pulled if it is bad. Bump them deliberately.
ARG CLAUDE_CODE_VERSION=2.1.325
ARG CODEX_VERSION=0.169.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq lsof procps \
 && rm -rf /var/lib/apt/lists/*

COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=uv /uv /uvx /usr/local/bin/

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_HOME=/opt/corepack \
    UV_CACHE_DIR=/opt/uv/cache \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    VGATE_HOME=/opt/vgate-home \
    CI=true
WORKDIR /opt/vgate
COPY --from=deps /opt/corepack /opt/corepack
COPY package.json ./
RUN corepack enable && pnpm --version
COPY --from=deps /opt/vgate/node_modules ./node_modules
COPY . .
COPY --from=build /opt/vgate/dist/vgate /usr/local/bin/vgate

# Playwright's browsers and their system libraries, at the version the lockfile pins.
RUN ./node_modules/.bin/playwright install --with-deps chromium \
 && chmod -R a+rX /opt/ms-playwright

RUN schemathesis=$(sed -n "s/^const SCHEMATHESIS = '\(.*\)';/\1/p" framework/cli/schemathesis.ts) \
 && commons=$(sed -n "s/^const ALLURE_COMMONS = '\(.*\)';/\1/p" framework/cli/schemathesis.ts) \
 && test -n "$schemathesis" && test -n "$commons" \
 && uvx --with "$commons" --from "$schemathesis" st --version

# The agent harnesses. Their model keys come from the runner's environment at run time (passed by name), never here.
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force

# The vgate runtime hydrated once, so a job installs nothing; a runtime that cannot be hydrated fails the build (a
# container could not install it later: it runs unprivileged). Then everything world-readable for that user.
# Doctor needs a project: an empty throwaway one, so only the runtime and the tools are checked (none of this
# repository's own services, whose compose stacks would need a daemon at build time).
RUN mkdir -p /tmp/hydrate/services \
 && printf 'version: %s\nservicesDir: services\n' "$(vgate version --json | jq -r .data.version)" > /tmp/hydrate/vgate.yaml \
 && vgate doctor --fix --root /tmp/hydrate --json >/dev/null \
 && rm -rf /tmp/hydrate \
 && vgate version && vgate skills list >/dev/null \
 && chmod -R a+rX /opt/vgate /opt/vgate-home /opt/uv

# Jobs run as an unprivileged user; the checkout and staging mounts are writable by it (the runner passes --user).
RUN useradd --create-home --uid 10001 runner
USER 10001
WORKDIR /workspace
CMD ["vgate", "help"]
