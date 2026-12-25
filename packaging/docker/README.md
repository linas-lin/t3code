# CT Code Docker (Ubuntu 24.04)

将 **CT Code 无头服务端（`t3 serve` + 内置 Web 前端）**、常用运维 CLI 和 5 个主流 Provider 运行环境打包为单个 Ubuntu 24.04 容器镜像。CT Studio 插件不打进镜像，容器启动后通过 CT Code 插件系统动态安装或挂载加载。

## 镜像内置清单

- **基础系统与运行时**：Ubuntu 24.04 LTS、Node.js 24 LTS（`>=24.22.0`，支持 `node:sqlite` 与插件构建）、`npm`、`tini`、非 root 用户 `ct`
- **CT Code 宿主**：`/opt/ct-code/`（`t3` / `ct-code` 命令位于 `/usr/local/bin`），默认监听 `0.0.0.0:3773`
- **5 个 Provider**：
  - `agy`（Antigravity CLI）
  - `codex`（OpenAI Codex CLI）
  - `claude`（Claude Code CLI + 内置 SDK）
  - `copilot`（`@github/copilot` CLI）
  - `Grok Build`（内置进程内 `@cursor/sdk`，无需额外装 `grok` CLI）
- **运维与插件常用 CLI**：`git`、`gh`、`kubectl`、`kubelogin`、`az`（Azure CLI）、`cloudflared`、`uv`、`python3`、`jq`、`rg`、`lsof`、`openssl`、`socat`

所有预装 CLI 均安装在 `/usr/local/bin` 或 `/opt/`，挂载 `/home/ct` 持久卷不会覆盖任何预装程序。

## 构建镜像

在 `t3code` 仓库根目录执行：

```bash
# 本机架构（Apple Silicon Mac / OrbStack 默认 linux/arm64）
docker build -f packaging/docker/Dockerfile -t ct-code:local .

# 交叉构建远程 x86_64 Linux 服务器镜像
docker buildx build --platform linux/amd64 -f packaging/docker/Dockerfile -t ct-code:amd64 --load .
```

## 启动与连接

```bash
docker compose -f packaging/docker/docker-compose.yml up -d
```

查看配对链接（首次接入 Web 或桌面端）：

```bash
docker compose -f packaging/docker/docker-compose.yml exec ct-code t3 pair
```

浏览器访问 `http://127.0.0.1:3773`（`docker-compose.yml` 默认仅绑定宿主机 `127.0.0.1`，避免公网服务器直接暴露明文 HTTP；如需经内网直连可设 `CT_CODE_BIND=0.0.0.0`，正式远程部署推荐走反代 HTTPS 或 Tailscale）。

## 常用无头认证

所有凭据默认落在持久卷 `/home/ct` 或 `/data/t3code`：

```bash
# 进入容器 shell
docker compose -f packaging/docker/docker-compose.yml exec ct-code bash

# GitHub CLI
gh auth login

# Azure CLI & AKS 集群凭据
az login --use-device-code
az aks get-credentials --resource-group <rg> --name <cluster>

# 各 Provider 登录（也可在 CT Code UI 设置页完成）
agy acp --login
codex login
claude auth login
```

## 动态安装 CT Studio 插件

容器启动并完成 `gh auth login`（或配置 SSH key）后，在 CT Code UI 的 **Plugins** 页面：

- 填入 `ct-studio` 仓库地址在线安装并勾选所需插件；或
- 在 `docker-compose.yml` 中挂载本地 `ct-studio` 目录到 `/workspaces/ct-studio`，通过 Local Path 加载。

## 注意事项

- **Grok Build 沙箱（Ubuntu AppArmor）**：Ubuntu 23.10+ 默认 AppArmor 会拦截 `@cursor/sdk` 的 `cursorsandbox`。在容器里使用 Grok Build 时，将 runtime mode 设为 `Full access`，或在宿主机放行对应 AppArmor profile。
- **BigQuery ADC**：镜像未预装重型 `gcloud` CLI；如需 BigQuery，将 `application_default_credentials.json` 挂载到容器并设置 `GOOGLE_APPLICATION_CREDENTIALS` 即可。
- **多人同机 VPN 隔离**：请勿挂载 `/var/run/docker.sock` 或使用 `network_mode: host`，后续可配合独立 WARP Sidecar 与插件内置的 `socks5` 模式接入内网。
