# ---------- 1) base: Codex CLI + tools the agent uses ----------
FROM node:22-bookworm-slim AS base
ENV DEBIAN_FRONTEND=noninteractive \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PIP_NO_CACHE_DIR=1

# Tools available to the agent inside its workspace.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git ripgrep zip unzip tini procps \
      python3 python3-pip python3-venv fonts-wqy-microhei \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf /usr/bin/python3 /usr/local/bin/python

RUN pip3 install pandas openpyxl matplotlib python-docx pypdf

# The real agent CLI. Pinned: the app depends on the `codex exec --json` event
# format, verified with this version. Override with --build-arg CODEX_VERSION=...
ARG CODEX_VERSION=0.180.0
RUN npm install -g @openai/codex@${CODEX_VERSION} && codex --version

# Codex exposes its `apply_patch` helper through a temp dir it prepends to PATH,
# but Debian's login shell (`bash -lc`, which Codex uses) resets PATH and loses it.
# A fixed symlink to the native binary keeps `apply_patch` available to the agent.
RUN ln -s "$(find /usr/local/lib/node_modules/@openai -type f -path '*/vendor/*' -name codex | head -1)" /usr/local/bin/apply_patch \
    && test -x /usr/local/bin/apply_patch

# ---------- 2) build the web UI ----------
FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------- 3) runtime: server + web UI on top of the base ----------
FROM base
WORKDIR /app
COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm install --omit=dev --no-audit --no-fund
COPY server/ ./server/
COPY --from=web /web/dist ./web/dist

# All state (sessions, workspaces, Codex's own history) lives in one volume.
RUN mkdir -p /data && chown -R node:node /data
ENV DATA_DIR=/data \
    PORT=3000 \
    NODE_ENV=production \
    HOME=/home/node
USER node
VOLUME /data
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
