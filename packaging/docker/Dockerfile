# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=24.22.2
ARG KUBECTL_VERSION=v1.32.3
ARG KUBELOGIN_VERSION=v0.2.8
ARG CLOUDFLARED_VERSION=2025.4.0

# -----------------------------------------------------------------------------
# Stage 1: Build CT Code web client + server bundle + hoisted runtime externals
# -----------------------------------------------------------------------------
FROM ubuntu:24.04 AS builder

ARG TARGETARCH
ARG NODE_VERSION

ENV DEBIAN_FRONTEND=noninteractive \
    CI=true

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    make \
    g++ \
    xz-utils \
    libatomic1 \
    pkg-config \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 24 LTS (supports both linux/amd64 and linux/arm64)
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) NODE_ARCH="x64" ;; \
      arm64) NODE_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz; \
    mkdir -p /usr/local/node; \
    tar -xJf /tmp/node.tar.xz -C /usr/local/node --strip-components=1; \
    rm -f /tmp/node.tar.xz

ENV PATH="/usr/local/node/bin:${PATH}"

WORKDIR /src

# Copy full workspace (filtered by packaging/docker/Dockerfile.dockerignore)
COPY . .

# Match root package.json `packageManager` pnpm version automatically
RUN set -eux; \
    PNPM_SPEC="$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json","utf8")).packageManager')"; \
    npm install -g "${PNPM_SPEC}" --no-audit --no-fund

# Install workspace dependencies (allow Node 24 LTS even though root engines.node targets SEA Node 26)
RUN --mount=type=cache,id=ct-code-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --config.engine-strict=false

# Build web frontend (CT Code brand) + server bundle (embeds apps/web/dist into apps/server/dist/client)
RUN VITE_APP_BRAND=ct ./node_modules/.bin/vp run --filter @t3tools/web build \
    && node apps/server/scripts/cli.ts build

# Stage pruned headless runtime (dist/ + hoisted external node_modules/)
RUN --mount=type=cache,id=ct-code-pnpm-store,target=/root/.local/share/pnpm/store \
    node scripts/ct-stage-docker-runtime.ts --out /stage --arch "${TARGETARCH}"

# -----------------------------------------------------------------------------
# Stage 2: Clean Ubuntu 24.04 runtime image with CT Code, ops CLIs, and 5 Providers
# -----------------------------------------------------------------------------
FROM ubuntu:24.04 AS runtime

ARG TARGETARCH
ARG KUBECTL_VERSION
ARG KUBELOGIN_VERSION
ARG CLOUDFLARED_VERSION
ARG CT_USER=ct
ARG CT_UID=1000
ARG CT_GID=1000

ENV DEBIAN_FRONTEND=noninteractive

# Base OS packages required by CT Code, Node 24, plugins, and common workflows
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libatomic1 \
    git \
    bash \
    curl \
    wget \
    openssl \
    lsof \
    jq \
    ripgrep \
    socat \
    python3 \
    unzip \
    gnupg \
    lsb-release \
    openssh-client \
    procps \
    tini \
    tzdata \
    # Shared libraries & fonts for CT Code's built-in ServerBrowser (chrome-headless-shell)
    libnss3 \
    libglib2.0-0t64 \
    libatk1.0-0t64 \
    libatk-bridge2.0-0t64 \
    libatspi2.0-0t64 \
    libdbus-1-3 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libxkbcommon0 \
    libgbm1 \
    libasound2t64 \
    libexpat1 \
    libpango-1.0-0 \
    libcairo2 \
    fontconfig \
    fonts-liberation \
    fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*

# Install GitHub CLI (gh) from official apt repository
RUN set -eux; \
    mkdir -p -m 755 /etc/apt/keyrings; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends gh; \
    rm -rf /var/lib/apt/lists/*

# Copy Node.js 24 LTS from builder (no compilers carried over)
COPY --from=builder /usr/local/node /usr/local/node
RUN ln -sf /usr/local/node/bin/node /usr/local/bin/node \
    && ln -sf /usr/local/node/bin/npm /usr/local/bin/npm \
    && ln -sf /usr/local/node/bin/npx /usr/local/bin/npx \
    && ln -sf /usr/local/node/bin/corepack /usr/local/bin/corepack

ENV PATH="/usr/local/node/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Install lightweight single-binary CLIs: kubectl, kubelogin (AKS AAD), cloudflared, uv
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) K8S_ARCH="amd64"; CF_ARCH="amd64"; UV_ARCH="x86_64" ;; \
      arm64) K8S_ARCH="arm64"; CF_ARCH="arm64"; UV_ARCH="aarch64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    # kubectl
    curl -fsSL "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${K8S_ARCH}/kubectl" \
      -o /usr/local/bin/kubectl; \
    chmod 0755 /usr/local/bin/kubectl; \
    # kubelogin (Azure AKS exec credential plugin)
    curl -fsSL "https://github.com/Azure/kubelogin/releases/download/${KUBELOGIN_VERSION}/kubelogin-linux-${K8S_ARCH}.zip" \
      -o /tmp/kubelogin.zip; \
    unzip -q /tmp/kubelogin.zip -d /tmp/kubelogin; \
    mv "/tmp/kubelogin/bin/linux_${K8S_ARCH}/kubelogin" /usr/local/bin/kubelogin; \
    chmod 0755 /usr/local/bin/kubelogin; \
    rm -rf /tmp/kubelogin /tmp/kubelogin.zip; \
    # cloudflared
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${CF_ARCH}" \
      -o /usr/local/bin/cloudflared; \
    chmod 0755 /usr/local/bin/cloudflared; \
    # uv + uvx
    curl -fsSL "https://github.com/astral-sh/uv/releases/latest/download/uv-${UV_ARCH}-unknown-linux-gnu.tar.gz" \
      -o /tmp/uv.tar.gz; \
    mkdir -p /tmp/uv; \
    tar -xzf /tmp/uv.tar.gz -C /tmp/uv --strip-components=1; \
    mv /tmp/uv/uv /tmp/uv/uvx /usr/local/bin/; \
    chmod 0755 /usr/local/bin/uv /usr/local/bin/uvx; \
    rm -rf /tmp/uv /tmp/uv.tar.gz

# Install Azure CLI (az) in an isolated venv via uv (works identically on linux/amd64 and linux/arm64)
RUN set -eux; \
    uv venv /opt/azure-cli --python python3; \
    uv pip install --python /opt/azure-cli/bin/python --no-cache azure-cli; \
    ln -sf /opt/azure-cli/bin/az /usr/local/bin/az

# Install Provider CLIs into system locations (/usr/local & /opt/providers) so mounting /home/ct never hides them:
# 1) GitHub Copilot CLI (@github/copilot)
# 2) Antigravity CLI (agy)
# 3) OpenAI Codex CLI (codex + codex-code-mode-host)
# 4) Claude Code CLI (claude)
# (Grok Build runs in-process via @cursor/sdk bundled in /opt/ct-code/node_modules)
RUN set -eux; \
    npm install -g @github/copilot --no-audit --no-fund; \
    ln -sf /usr/local/node/bin/copilot /usr/local/bin/copilot

RUN set -eux; \
    mkdir -p /opt/providers /tmp/install-agy; \
    HOME=/tmp/install-agy curl -fsSL https://antigravity.google/cli/install.sh | HOME=/tmp/install-agy bash; \
    AGY_BIN="$(readlink -f /tmp/install-agy/.local/bin/agy)"; \
    cp -a "${AGY_BIN}" /usr/local/bin/agy; \
    chmod 0755 /usr/local/bin/agy; \
    rm -rf /tmp/install-agy

RUN set -eux; \
    mkdir -p /opt/providers/codex /tmp/install-codex; \
    HOME=/tmp/install-codex \
    CODEX_HOME=/opt/providers/codex \
    CODEX_INSTALL_DIR=/usr/local/bin \
    CODEX_NON_INTERACTIVE=1 \
      bash -c 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'; \
    chmod -R a+rX /opt/providers/codex; \
    test -x /usr/local/bin/codex; \
    rm -rf /tmp/install-codex

RUN set -eux; \
    mkdir -p /opt/providers/claude /tmp/install-claude; \
    HOME=/tmp/install-claude bash -c 'curl -fsSL https://claude.ai/install.sh | bash'; \
    CLAUDE_BIN="$(readlink -f /tmp/install-claude/.local/bin/claude)"; \
    cp -a "${CLAUDE_BIN}" /opt/providers/claude/claude; \
    ln -sf /opt/providers/claude/claude /usr/local/bin/claude; \
    chmod 0755 /opt/providers/claude/claude; \
    rm -rf /tmp/install-claude

# Create non-root runtime user (Ubuntu 24.04 ships with UID/GID 1000 `ubuntu` user)
RUN set -eux; \
    if getent passwd "${CT_UID}" >/dev/null 2>&1; then \
      OLD_USER="$(getent passwd "${CT_UID}" | cut -d: -f1)"; \
      userdel -r "${OLD_USER}" || true; \
    fi; \
    if getent group "${CT_GID}" >/dev/null 2>&1; then \
      OLD_GROUP="$(getent group "${CT_GID}" | cut -d: -f1)"; \
      if [ "${OLD_GROUP}" != "${CT_USER}" ]; then \
        groupmod -n "${CT_USER}" "${OLD_GROUP}"; \
      fi; \
    else \
      groupadd -g "${CT_GID}" "${CT_USER}"; \
    fi; \
    useradd -m -s /bin/bash -u "${CT_UID}" -g "${CT_GID}" "${CT_USER}"; \
    mkdir -p /data/t3code /workspaces; \
    chown -R "${CT_UID}:${CT_GID}" /data/t3code /workspaces "/home/${CT_USER}"

# Copy staged CT Code headless server runtime (read-only to the non-root runtime user)
COPY --from=builder /stage /opt/ct-code

# Install CLI wrappers and container entrypoint
RUN printf '#!/usr/bin/env bash\nexec /usr/local/node/bin/node /opt/ct-code/dist/bin.mjs "$@"\n' \
      > /usr/local/bin/t3 \
    && chmod 0755 /usr/local/bin/t3 \
    && ln -sf /usr/local/bin/t3 /usr/local/bin/ct-code

COPY --chmod=0755 packaging/docker/entrypoint.sh /usr/local/bin/ct-code-entrypoint.sh

USER ${CT_USER}
WORKDIR /workspaces

# Keep NODE_ENV unset so workspaces and dynamically built plugins still install devDependencies.
ENV HOME="/home/${CT_USER}" \
    SHELL="/bin/bash" \
    T3CODE_HOME="/data/t3code" \
    T3CODE_HOST="0.0.0.0" \
    T3CODE_PORT="3773" \
    T3CODE_NO_BROWSER="true" \
    CT_RUNTIME_PROFILE="container" \
    T3CODE_SERVER_BROWSER_SANDBOX="0" \
    NODE_OPTIONS="--dns-result-order=ipv4first"

EXPOSE 3773

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${T3CODE_PORT:-3773}/" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ct-code-entrypoint.sh"]
CMD ["serve"]
