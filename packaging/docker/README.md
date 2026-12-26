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
- **内置浏览器运行依赖**：Chromium headless shell 所需 GTK/NSS/GBM/Pango/Cairo 系统库与中文字体（`fonts-wqy-zenhei`），供 CT Code 预览与插件内置授权弹窗使用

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

## 公司内网 VPN（可选）

容器版 CT Code 默认不挂载 `/var/run/docker.sock`、不使用 `network_mode: host`。需要访问公司内网（MySQL / Mongo / Kibana / BA Flow 等）时，叠加 `docker-compose.warp.yml` 启动即可：

```bash
CT_CODE_PORT=3773 docker compose -p ct-alice \
  -f packaging/docker/docker-compose.yml \
  -f packaging/docker/docker-compose.warp.yml up -d
```

启动后不需要再执行任何命令，全部在 CT Ops 设置的 **VPN** 页完成：

- **首次使用某个环境**：点「登录并连接」，在内置浏览器里登录公司账号，之后自动注册并连接。注册信息保存在数据卷里。
- **日常使用**：在「自动启动环境」里的环境会在查询时自动连接，空闲超过设定时间后自动停止；也可以手动启动、停止。

四个环境（`qa`、`uat`、`prod`、`ba`）的 Sidecar 随 Stack 启动，但 WARP 只在使用时运行，停止时每个约占几 MB 内存。不需要的环境可以不启动，例如 `--scale warp-prod=0 --scale warp-ba=0`。

### 多人共用一台服务器

每人使用不同的 `-p <project>` 和 `CT_CODE_PORT`，网络、数据卷和 WARP 设备注册互相隔离：

```bash
CT_CODE_PORT=3774 docker compose -p ct-bob \
  -f packaging/docker/docker-compose.yml \
  -f packaging/docker/docker-compose.warp.yml up -d
```

### 工作方式

- `ct-ops` / `ba-lab` 的网络模式统一用 `ct-vpn`，同一份团队配置模板可直接导入本机版和容器版。镜像内置 `CT_RUNTIME_PROFILE=container`，插件据此使用下表的端口。`socks5` 只用于接入自定义代理。
- `warp-supervisor.sh` 在 Sidecar 内管理 WARP。CT Ops 通过只存在于内存的共享卷 `warp-control` 发送启动、停止和注册请求，注册凭据读取后立即删除。
- `entrypoint.sh` 用 `socat` 把以下本地端口转发到同 Stack 的 Sidecar（由 `CT_SOCKS_FORWARDS` 控制，仅监听容器内 `127.0.0.1`）：

| 环境   | `ct-code` 本地端口 | 转发目标         |
| ------ | ------------------ | ---------------- |
| `qa`   | `127.0.0.1:1081`   | `warp-qa:1080`   |
| `uat`  | `127.0.0.1:1082`   | `warp-uat:1080`  |
| `prod` | `127.0.0.1:1083`   | `warp-prod:1080` |
| `ba`   | `127.0.0.1:1084`   | `warp-ba:1080`   |

## 注意事项

- **Grok Build 沙箱（Ubuntu AppArmor）**：Ubuntu 23.10+ 默认 AppArmor 会拦截 `@cursor/sdk` 的 `cursorsandbox`。在容器里使用 Grok Build 时，将 runtime mode 设为 `Full access`，或在宿主机放行对应 AppArmor profile。
- **BigQuery ADC**：镜像未预装重型 `gcloud` CLI；如需 BigQuery，将 `application_default_credentials.json` 挂载到容器并设置 `GOOGLE_APPLICATION_CREDENTIALS` 即可。
- **权限边界与宿主机加固**：`ct-code` 主容器始终保持非 root、零特权、不挂 `docker.sock`；WARP Sidecar 仅授予建 TUN 隧道与 nftables 所需的 `NET_ADMIN` 和 `/dev/net/tun`（不开启 `privileged: true`）。多人共享宿主机时，建议在宿主机 `/proc` 挂载 `hidepid=2`，进一步隔离不同用户的进程命令行视图。
- **内置浏览器沙箱与 `/dev/shm`**：`docker-compose.yml` 默认配置 `shm_size: "1gb"` 与 `T3CODE_SERVER_BROWSER_SANDBOX=0`（默认无特权容器无法开启 Chromium user namespace 沙箱）。如需直接 `docker run`，请附加 `--shm-size=1g` 避免 Chromium 渲染进程因 64 MB 默认 `/dev/shm` 崩溃；若在安全敏感的多租户宿主机需要启用 Chromium 内部沙箱，可为容器挂载允许 `clone(CLONE_NEWUSER)` 的自定义 seccomp profile 并将 `T3CODE_SERVER_BROWSER_SANDBOX` 设为 `1`。
