#!/usr/bin/env node
// Captures a short-lived Cloudflare WARP registration callback URL via local Chrome CDP.
// Never echoes cookies/tokens, never sends cookies off `<org>.cloudflareaccess.com`, stores secrets 0600.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/;
const CALLBACK_RE = /com\.cloudflare\.warp:\/\/[^\s"'<>`\\]+/g;

function die(message, code = 1) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(code);
}

function usage() {
  process.stdout.write(`Usage:
  node ./packaging/docker/warp-token.mjs --org <cf-org> [--copy] [--out-file <path>] [--no-cache] [--timeout <sec>] [--profile-dir <dir>] [--chrome <path>]

Obtains a short-lived Cloudflare WARP registration callback URL using a local
Chrome/Chromium login window (reusing a cached CF_Authorization cookie when still valid).
Requires Node.js 22+ (built-in fetch & WebSocket).

Options:
  --org <cf-org>       Cloudflare Zero Trust organization subdomain (required).
  --copy               Copy the callback URL to the system clipboard (default if --out-file is not set).
  --out-file <path>    Write the callback URL atomically (mode 0600) to a file instead of printing it.
  --no-cache           Clear cached Cloudflare Access session and force a fresh browser login.
  --timeout <seconds>  Browser login timeout in seconds (default: 300).
  --profile-dir <dir>  Dedicated Chrome profile directory (default: ~/.config/ct-code-warp/chrome-profile).
  --chrome <path>      Explicit path to Chrome/Chromium executable.
  -h, --help           Show this help.
`);
}

function requireOptionValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || !next.trim() || next.startsWith("-")) {
    die(`${flag} requires a non-empty value.`);
  }
  return next;
}

function parseArgs(argv) {
  const opts = {
    org: "",
    copy: false,
    outFile: "",
    timeoutSec: 300,
    profileDir: NodePath.join(NodeOS.homedir(), ".config", "ct-code-warp", "chrome-profile"),
    chromePath: "",
    useCache: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--org":
        opts.org = requireOptionValue(argv, i, "--org").trim().toLowerCase();
        i += 1;
        break;
      case "--copy":
        opts.copy = true;
        break;
      case "--out-file":
        opts.outFile = requireOptionValue(argv, i, "--out-file");
        i += 1;
        break;
      case "--timeout": {
        const raw = requireOptionValue(argv, i, "--timeout");
        i += 1;
        const parsed = Number.parseInt(raw, 10);
        if (!/^[1-9][0-9]*$/.test(raw) || parsed > 1800) {
          die("--timeout must be an integer between 1 and 1800.");
        }
        opts.timeoutSec = parsed;
        break;
      }
      case "--profile-dir":
        opts.profileDir = requireOptionValue(argv, i, "--profile-dir");
        i += 1;
        break;
      case "--chrome":
        opts.chromePath = requireOptionValue(argv, i, "--chrome");
        i += 1;
        break;
      case "--no-cache":
        opts.useCache = false;
        break;
      case "-h":
      case "--help":
        usage();
        process.exit(0);
      default:
        die(`Unknown option: ${arg} (use --help for usage)`);
    }
  }

  if (!opts.org || !ORG_RE.test(opts.org)) {
    die("Valid --org is required (letters, digits, and hyphens only).");
  }
  if (!opts.copy && !opts.outFile) {
    opts.copy = true;
  }
  return opts;
}

export function decodeHtmlEntities(text) {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&#38;/g, "&")
    .replace(/&#x26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#x22;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

export function parseCallbackUrl(htmlBody, org) {
  const expectedHost = `${org.toLowerCase()}.cloudflareaccess.com`;
  const decoded = decodeHtmlEntities(htmlBody);
  const matches = decoded.match(CALLBACK_RE) ?? [];
  for (const candidate of matches) {
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === "com.cloudflare.warp:" &&
        parsed.hostname.toLowerCase() === expectedHost &&
        parsed.pathname === "/auth" &&
        Boolean(parsed.searchParams.get("token")?.trim())
      ) {
        return candidate;
      }
    } catch {
      // Ignore malformed candidates
    }
  }
  return null;
}

export async function fetchCallbackWithCookie(cookieHeader, org, timeoutMs = 15_000) {
  if (!/^CF_Authorization=[^\s;\r\n]+$/.test(cookieHeader)) {
    return null;
  }
  const expectedHost = `${org.toLowerCase()}.cloudflareaccess.com`;
  const expectedOrigin = `https://${expectedHost}`;
  let currentUrl = `${expectedOrigin}/warp`;

  for (let hop = 0; hop < 5; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      try {
        response = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Cookie: cookieHeader,
            Accept: "text/html",
          },
        });
      } catch {
        throw new Error("Cannot reach Cloudflare Access; check your network and retry.");
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) return null;
        const directCallback = parseCallbackUrl(location, org);
        if (directCallback) return directCallback;
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return null;
        }
        if (nextUrl.origin.toLowerCase() !== expectedOrigin) {
          return null;
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Cloudflare returned HTTP ${response.status}; retry later.`);
      }

      let body;
      try {
        body = (await response.text()).slice(0, 2_000_000);
      } catch {
        throw new Error("Timed out reading Cloudflare Access response; retry.");
      }
      return parseCallbackUrl(body, org);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function atomicWritePrivate(filePath, content) {
  const dir = NodePath.dirname(NodePath.resolve(filePath));
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = NodePath.join(
    dir,
    `.tmp-${process.pid}-${NodeCrypto.randomBytes(8).toString("hex")}`,
  );
  try {
    await NodeFSP.writeFile(tmpPath, content, { mode: 0o600, flag: "wx", encoding: "utf8" });
    await NodeFSP.chmod(tmpPath, 0o600);
    await NodeFSP.rename(tmpPath, filePath);
  } catch (err) {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function detectChromeExecutable(explicitPath) {
  if (explicitPath) {
    if (!NodeFS.existsSync(explicitPath)) {
      die(`Configured Chrome executable not found: ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];

  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  die("Could not find Chrome/Chromium. Install Google Chrome or pass --chrome <path>.");
}

async function readDevToolsWsUrl(chromeChild, profileDir, deadlineMs, isCancelled, getSpawnError) {
  let stderrBuf = "";
  let resolvedWs = "";
  let childExited = false;

  const onStderr = (chunk) => {
    stderrBuf = (stderrBuf + String(chunk)).slice(-16384);
    const match = stderrBuf.match(DEVTOOLS_WS_RE);
    if (match?.[1]) resolvedWs = match[1];
  };
  const onExit = () => {
    childExited = true;
  };
  chromeChild.stderr?.on("data", onStderr);
  chromeChild.once("exit", onExit);

  try {
    while (Date.now() < deadlineMs) {
      if (isCancelled()) throw new Error("Cancelled");
      const spawnErr = getSpawnError();
      if (spawnErr) throw spawnErr;
      if (resolvedWs) return resolvedWs;
      if (childExited) {
        throw new Error(
          "Chrome exited before DevTools became ready. Close any window using the dedicated WARP login profile and retry.",
        );
      }
      try {
        const activePort = await NodeFSP.readFile(
          NodePath.join(profileDir, "DevToolsActivePort"),
          "utf8",
        );
        const [portLine, pathLine] = activePort.trim().split(/\r?\n/);
        if (portLine && /^\d+$/.test(portLine.trim()) && pathLine?.trim().startsWith("/")) {
          return `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`;
        }
      } catch {
        // Not written yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Timed out waiting for Chrome DevTools endpoint.");
  } finally {
    chromeChild.stderr?.off("data", onStderr);
    chromeChild.off("exit", onExit);
    // Drain subsequent stderr so Chrome never blocks on a full OS pipe buffer.
    chromeChild.stderr?.resume();
  }
}

function createCdpClient(wsUrl, connectTimeoutMs = 10_000) {
  return new Promise((resolveClient, rejectClient) => {
    const ws = new globalThis.WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    let opened = false;
    let closed = false;

    const connectTimer = setTimeout(() => {
      if (!opened && !closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        rejectClient(new Error("Timed out connecting to Chrome DevTools WebSocket."));
      }
    }, connectTimeoutMs);

    const rejectAll = (err) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    ws.addEventListener("open", () => {
      if (closed) return;
      opened = true;
      clearTimeout(connectTimer);
      resolveClient({
        isClosed() {
          return closed;
        },
        send(method, params = {}, timeoutMs = 5_000) {
          if (closed) return Promise.reject(new Error("CDP socket closed"));
          const id = nextId++;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out`));
            }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (sendErr) {
              clearTimeout(timer);
              pending.delete(id);
              rej(sendErr instanceof Error ? sendErr : new Error("CDP send failed"));
            }
          });
        },
        close() {
          closed = true;
          clearTimeout(connectTimer);
          rejectAll(new Error("CDP closed"));
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      });
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
          else entry.resolve(msg.result);
        }
      } catch {
        // ignore
      }
    });

    ws.addEventListener("error", () => {
      const err = new Error("Chrome DevTools WebSocket error");
      clearTimeout(connectTimer);
      if (!closed) {
        closed = true;
        rejectAll(err);
        if (!opened) rejectClient(err);
      }
    });

    ws.addEventListener("close", () => {
      const err = new Error("Chrome DevTools connection closed");
      clearTimeout(connectTimer);
      const wasOpened = opened;
      closed = true;
      rejectAll(err);
      if (!wasOpened) rejectClient(err);
    });
  });
}

async function stopChrome(child, cdp) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  if (cdp && !cdp.isClosed()) {
    await cdp.send("Browser.close", {}, 1_000).catch(() => {});
  }

  const waitForExit = (ms) =>
    new Promise((resolveWait) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveWait(true);
        return;
      }
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolveWait(false);
      }, ms);
      const onExit = () => {
        clearTimeout(timer);
        resolveWait(true);
      };
      child.once("exit", onExit);
    });

  if (await waitForExit(1_000)) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  if (await waitForExit(2_000)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
}

async function obtainCallbackViaBrowser(opts, cookieCachePath) {
  const chromePath = detectChromeExecutable(opts.chromePath);
  const profileDir = NodePath.resolve(opts.profileDir);
  await NodeFSP.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await NodeFSP.chmod(profileDir, 0o700);
  await NodeFSP.rm(NodePath.join(profileDir, "DevToolsActivePort"), { force: true }).catch(
    () => {},
  );

  const targetHost = `${opts.org.toLowerCase()}.cloudflareaccess.com`;
  const loginUrl = `https://${targetHost}/warp`;
  const initialUrl = opts.useCache ? loginUrl : "about:blank";
  const deadlineMs = Date.now() + opts.timeoutSec * 1000;

  let cancelledSignal = null;
  const onSignal = (sig) => {
    cancelledSignal = sig;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

  process.stderr.write(`Opening Chrome for Cloudflare Zero Trust login (${loginUrl})...\n`);
  const chrome = NodeChildProcess.spawn(
    chromePath,
    [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      initialUrl,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let exited = false;
  let spawnError = null;
  chrome.once("exit", () => {
    exited = true;
  });
  chrome.once("error", (err) => {
    spawnError = new Error(`Failed to launch Chrome (${err.code || "spawn error"}).`);
    exited = true;
  });

  let cdp = null;
  try {
    const wsUrl = await readDevToolsWsUrl(
      chrome,
      profileDir,
      Math.min(deadlineMs, Date.now() + 20_000),
      () => cancelledSignal !== null,
      () => spawnError,
    );
    cdp = await createCdpClient(wsUrl);

    if (!opts.useCache) {
      // Clear cached cookies inside the dedicated Chrome profile before opening the login URL.
      await cdp.send("Storage.clearCookies", {});
      const created = await cdp.send("Target.createTarget", { url: loginUrl });
      const targetsRes = await cdp.send("Target.getTargets", {}).catch(() => null);
      const targets = Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : [];
      for (const t of targets) {
        if (
          t?.type === "page" &&
          t.targetId &&
          t.targetId !== created?.targetId &&
          t.url === "about:blank"
        ) {
          await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
        }
      }
    }

    let seenPageTarget = false;
    let lastFetchError = "";
    const rejectedCookies = new Set();

    while (Date.now() < deadlineMs) {
      if (cancelledSignal !== null) {
        const sigCode =
          cancelledSignal === "SIGINT" ? 130 : cancelledSignal === "SIGHUP" ? 129 : 143;
        throw Object.assign(new Error("Login cancelled."), { exitCode: sigCode });
      }
      if (spawnError) throw spawnError;
      if (exited || cdp.isClosed()) {
        throw new Error("Chrome login window was closed before authentication completed.");
      }

      // Detect macOS window close (where the Chrome process keeps running with 0 page targets).
      try {
        const targetsRes = await cdp.send("Target.getTargets", {});
        const pageTargets = (
          Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : []
        ).filter((t) => t?.type === "page");
        if (pageTargets.length > 0) {
          seenPageTarget = true;
        } else if (seenPageTarget) {
          throw new Error("Chrome login window was closed before authentication completed.");
        }
      } catch (targetErr) {
        if (targetErr instanceof Error && targetErr.message.includes("window was closed")) {
          throw targetErr;
        }
        if (exited || cdp.isClosed()) {
          throw new Error("Chrome login window was closed before authentication completed.", {
            cause: targetErr,
          });
        }
      }

      try {
        const res = await cdp.send("Storage.getCookies", {});
        const cookies = Array.isArray(res?.cookies) ? res.cookies : [];
        const nowSec = Date.now() / 1000;

        for (const c of cookies) {
          if (c?.name !== "CF_Authorization" || typeof c.value !== "string" || !c.value) continue;
          const domain = String(c.domain ?? "")
            .toLowerCase()
            .replace(/^\./, "");
          if (domain !== targetHost && !targetHost.endsWith(`.${domain}`)) continue;
          if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec) continue;

          const cookieHeader = `CF_Authorization=${c.value}`;
          if (rejectedCookies.has(cookieHeader)) continue;
          try {
            const callbackUrl = await fetchCallbackWithCookie(cookieHeader, opts.org);
            if (callbackUrl) {
              await atomicWritePrivate(cookieCachePath, `${cookieHeader}\n`).catch(() => {});
              return callbackUrl;
            }
            rejectedCookies.add(cookieHeader);
          } catch (err) {
            lastFetchError = err instanceof Error ? err.message : "Cloudflare verification failed";
          }
        }
      } catch {
        if (exited || cdp.isClosed()) {
          throw new Error("Chrome login window was closed before authentication completed.");
        }
      }

      await new Promise((r) => setTimeout(r, 1_500));
    }

    throw new Error(lastFetchError || "Timed out waiting for Cloudflare login to complete.");
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    await stopChrome(chrome, cdp);
    cdp?.close();
  }
}

function writeClipboard(text, timeoutMs = 5_000) {
  const candidates = [
    ["pbcopy", []],
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
  ];

  return new Promise((resolveClip, rejectClip) => {
    const tryNext = (index) => {
      if (index >= candidates.length) {
        rejectClip(
          new Error(
            "No clipboard tool found (requires pbcopy on macOS or wl-copy/xclip/xsel on Linux).",
          ),
        );
        return;
      }
      const [cmd, args] = candidates[index];
      const child = NodeChildProcess.spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
      let handled = false;
      const timer = setTimeout(() => {
        if (handled) return;
        handled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        tryNext(index + 1);
      }, timeoutMs);

      const finish = (ok) => {
        if (handled) return;
        handled = true;
        clearTimeout(timer);
        if (ok) resolveClip(cmd);
        else tryNext(index + 1);
      };

      child.stdin.on("error", () => {
        // Ignore EPIPE when a clipboard candidate exits immediately without reading stdin.
      });
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
      try {
        child.stdin.end(text, "utf8");
      } catch {
        finish(false);
      }
    };
    tryNext(0);
  });
}

async function main() {
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  if (
    nodeMajor < 22 ||
    typeof globalThis.fetch !== "function" ||
    typeof globalThis.WebSocket !== "function"
  ) {
    die(`Node.js 22+ is required (found v${process.versions.node}).`);
  }

  const opts = parseArgs(process.argv.slice(2));
  const cacheDir = NodePath.join(NodeOS.homedir(), ".config", "ct-code-warp");
  await NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await NodeFSP.chmod(cacheDir, 0o700);
  const cookieCachePath = NodePath.join(cacheDir, `cookie-${opts.org}`);

  let callbackUrl = null;
  if (!opts.useCache) {
    await NodeFSP.rm(cookieCachePath, { force: true }).catch(() => {});
  } else {
    try {
      const cachedCookie = (await NodeFSP.readFile(cookieCachePath, "utf8")).trim();
      if (cachedCookie) {
        callbackUrl = await fetchCallbackWithCookie(cachedCookie, opts.org);
        if (callbackUrl) {
          process.stderr.write(
            "Reused cached Cloudflare Access session to mint a fresh WARP token.\n",
          );
        }
      }
    } catch {
      // Cache miss or expired cookie; fall through to interactive Chrome login.
    }
  }

  if (!callbackUrl) {
    callbackUrl = await obtainCallbackViaBrowser(opts, cookieCachePath);
  }

  if (opts.outFile) {
    await atomicWritePrivate(opts.outFile, `${callbackUrl}\n`);
  }
  if (opts.copy) {
    const tool = await writeClipboard(callbackUrl);
    process.stderr.write(
      `WARP registration callback URL copied to clipboard via ${tool} (not echoed to terminal).\n`,
    );
    process.stderr.write(
      "Paste it into warp-register.sh promptly; Cloudflare tokens expire quickly.\n",
    );
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      NodeFS.realpathSync(NodePath.resolve(process.argv[1])) ===
      NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
    );
  }
}

if (isDirectEntrypoint()) {
  main().catch((err) => {
    const exitCode = typeof err?.exitCode === "number" ? err.exitCode : 1;
    const msg = err instanceof Error ? err.message : "Unexpected error obtaining WARP token.";
    die(msg, exitCode);
  });
}
