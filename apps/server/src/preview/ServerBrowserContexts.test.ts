// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthSessionCookieStore } from "./AuthSessionCookieStore.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = {
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
};

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => []),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
  browserType: {
    launch: launches.launch,
    launchPersistentContext: launches.persistent,
  },
  fs: {
    mkdir: launches.mkdir,
    rm: launches.rm,
    readdir: launches.readdir,
  },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
  launches.readdir.mockReset().mockResolvedValue([]);
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("adds to the features Playwright disables instead of replacing them", async () => {
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const browserType = Object.assign(Object.create(chromium), { launch: launches.launch });
    const pool = new ServerBrowserContexts({ ...options(), browserType });
    await pool.contextFor("default", "agent");
    const { args, ignoreDefaultArgs } = launches.launch.mock.calls[0]![0]!;
    const isFeatures = (arg: string) => arg.startsWith("--disable-features=");
    const replaced = (ignoreDefaultArgs as string[]).filter(isFeatures);
    expect(replaced).toEqual([expect.stringContaining("Translate")]);
    expect(args!.filter(isFeatures)).toEqual([`${replaced[0]},WebAssemblyTrapHandler`]);
    await pool.close();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("close waits for an in-flight profile clear to finish", async () => {
    vi.useFakeTimers();
    try {
      launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work-team");
      const order: string[] = [];
      launches.rm.mockImplementationOnce(async () => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- fake timer, advanced below; lets close() settle first if it does not wait for the clear
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("removed");
      });
      const clearing = pool.clearProfile("work-team");
      const closing = pool.close().then(() => order.push("closed"));
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([clearing, closing]);
      expect(order).toEqual(["removed", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never launches a profile queued behind a clear once the pool is closing", async () => {
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work-team");
    const clearing = pool.clearProfile("work-team");
    const reopening = pool.contextFor("work-team");
    const closing = pool.close();
    await expect(reopening).rejects.toThrow("The preview browser is closed.");
    await Promise.all([clearing, closing]);
    expect(configuration.executable).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledOnce();
    expect(launches.persistent).toHaveBeenCalledOnce();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it("reuses one persistent profile directory across proxy switches by closing the previous context first", async () => {
    const direct = makeContext();
    const qaProxied = makeContext();
    const uatProxied = makeContext();
    const closeGate = Promise.withResolvers<void>();
    const directClosed = Promise.withResolvers<void>();
    const origDirectClose = direct.close;
    direct.close = vi.fn(async () => {
      directClosed.resolve();
      await closeGate.promise;
      await origDirectClose();
    });

    launches.persistent
      .mockResolvedValueOnce(direct as unknown as BrowserContext)
      .mockResolvedValueOnce(qaProxied as unknown as BrowserContext)
      .mockResolvedValueOnce(uatProxied as unknown as BrowserContext);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });

    const directCtx = await pool.contextFor("ct-plugin-auth");
    expect(await pool.contextFor("ct-plugin-auth")).toBe(directCtx);
    expect(launches.persistent).toHaveBeenCalledTimes(1);
    expect(launches.persistent.mock.calls[0]![0]).toBe("/test/profiles/ct-plugin-auth");

    // Switching to a proxied context must wait until the direct context finishes closing.
    const qaPromise = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
    await directClosed.promise;
    expect(launches.persistent).toHaveBeenCalledTimes(1);

    closeGate.resolve();
    const qaCtx = await qaPromise;
    expect(qaCtx).toBe(qaProxied);
    expect(onContextClose).toHaveBeenCalledWith(directCtx);
    expect(launches.persistent).toHaveBeenCalledTimes(2);
    expect(launches.persistent.mock.calls[1]![0]).toBe("/test/profiles/ct-plugin-auth");
    expect(launches.persistent.mock.calls[1]![1]).toMatchObject({
      proxy: { server: "socks5://127.0.0.1:1081" },
    });

    // Switching to another proxy reuses the exact same profile directory after closing QA.
    const uatCtx = await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1082");
    expect(uatCtx).toBe(uatProxied);
    expect(qaProxied.close).toHaveBeenCalledTimes(1);
    expect(launches.persistent.mock.calls[2]![0]).toBe("/test/profiles/ct-plugin-auth");
    expect(launches.persistent.mock.calls[2]![1]).toMatchObject({
      proxy: { server: "socks5://127.0.0.1:1082" },
    });

    // clearProfile closes the active proxied context, removes base + legacy --proxy-* dirs,
    // and blocks concurrent contextFor until deletion completes.
    launches.readdir.mockResolvedValueOnce([
      "ct-plugin-auth",
      "ct-plugin-auth--proxy-deadbeef1234",
      "other-profile",
      "ct-plugin-auth-other",
    ]);

    const releaseRm = Promise.withResolvers<void>();
    const rmStarted = Promise.withResolvers<void>();
    launches.rm.mockImplementationOnce(async () => {
      rmStarted.resolve();
      await releaseRm.promise;
    });

    const clearing = pool.clearProfile("ct-plugin-auth");
    await rmStarted.promise;

    const nextProxied = makeContext();
    launches.persistent.mockResolvedValueOnce(nextProxied as unknown as BrowserContext);
    let reopened = false;
    const reopenPromise = pool
      .contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081")
      .then((ctx) => {
        reopened = true;
        return ctx;
      });
    await Promise.resolve();
    expect(reopened).toBe(false);

    releaseRm.resolve();
    await clearing;
    expect(await reopenPromise).toBe(nextProxied);

    expect(uatProxied.close).toHaveBeenCalledTimes(1);
    expect(launches.rm).toHaveBeenCalledWith("/test/profiles/ct-plugin-auth", {
      recursive: true,
      force: true,
    });
    expect(launches.rm).toHaveBeenCalledWith("/test/profiles/ct-plugin-auth--proxy-deadbeef1234", {
      recursive: true,
      force: true,
    });
    expect(launches.rm).not.toHaveBeenCalledWith(
      expect.stringContaining("other-profile"),
      expect.anything(),
    );
    expect(launches.rm).not.toHaveBeenCalledWith(
      expect.stringContaining("ct-plugin-auth-other"),
      expect.anything(),
    );

    await pool.close();
  });

  it("skips launching a superseded proxy switch when a newer proxy request arrives while closing", async () => {
    const direct = makeContext();
    const uatProxied = makeContext();
    const closeGate = Promise.withResolvers<void>();
    const directClosing = Promise.withResolvers<void>();
    const origDirectClose = direct.close;
    direct.close = vi.fn(async () => {
      directClosing.resolve();
      await closeGate.promise;
      await origDirectClose();
    });

    launches.persistent
      .mockResolvedValueOnce(direct as unknown as BrowserContext)
      .mockResolvedValueOnce(uatProxied as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());

    await pool.contextFor("ct-plugin-auth");
    const qaPromise = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
    await directClosing.promise;
    const uatPromise = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1082");

    closeGate.resolve();
    await expect(qaPromise).rejects.toThrow("The preview browser context was replaced.");
    expect(await uatPromise).toBe(uatProxied);
    // Only direct + UAT launched; superseded QA never spawned Chromium.
    expect(launches.persistent).toHaveBeenCalledTimes(2);
    expect(launches.persistent.mock.calls[1]![1]).toMatchObject({
      proxy: { server: "socks5://127.0.0.1:1082" },
    });

    await pool.close();
  });

  it("restricts persistent proxy contexts to ct-plugin-auth profiles and supports switching back to direct", async () => {
    const proxied = makeContext();
    const direct = makeContext();
    launches.persistent
      .mockResolvedValueOnce(proxied as unknown as BrowserContext)
      .mockResolvedValueOnce(direct as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());

    await expect(pool.contextFor("default", undefined, "socks5://127.0.0.1:1081")).rejects.toThrow(
      "restricted to dedicated plugin auth profiles",
    );
    expect(launches.persistent).not.toHaveBeenCalled();

    expect(await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081")).toBe(
      proxied,
    );
    // Blank string normalizes to direct (undefined) and switches back cleanly on the same dir.
    expect(await pool.contextFor("ct-plugin-auth", undefined, "")).toBe(direct);
    expect(proxied.close).toHaveBeenCalledTimes(1);
    expect(launches.persistent.mock.calls[1]![0]).toBe("/test/profiles/ct-plugin-auth");
    expect(launches.persistent.mock.calls[1]![1]).not.toHaveProperty("proxy");

    await pool.close();
  });

  it("closes an in-flight superseded persistent context before launching its replacement without firing onContextClose", async () => {
    const first = makeContext();
    const second = makeContext();
    const firstLaunch = Promise.withResolvers<BrowserContext>();
    const firstStarted = Promise.withResolvers<void>();
    launches.persistent
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstLaunch.promise;
      })
      .mockResolvedValueOnce(second as unknown as BrowserContext);

    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });

    const p1 = pool.contextFor("ct-plugin-auth");
    await firstStarted.promise;
    const p2 = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");

    firstLaunch.resolve(first as unknown as BrowserContext);
    await expect(p1).rejects.toThrow("The preview browser context was replaced.");
    expect(await p2).toBe(second);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(onContextClose).not.toHaveBeenCalledWith(first);

    await pool.close();
  });

  it("closes leaked contexts on addInitScript failure and preserves clearProfile error boundaries", async () => {
    const broken = makeContext();
    broken.addInitScript = vi.fn(async () => {
      throw new Error("init failed");
    });
    const healthy = makeContext();
    launches.persistent
      .mockResolvedValueOnce(broken as unknown as BrowserContext)
      .mockResolvedValueOnce(healthy as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());

    await expect(pool.contextFor("ct-plugin-auth")).rejects.toThrow("init failed");
    expect(broken.close).toHaveBeenCalledTimes(1);

    // Subsequent launch succeeds cleanly on the same profile.
    expect(await pool.contextFor("ct-plugin-auth")).toBe(healthy);

    // If clearProfile fails to close the running context, it must not delete the directory.
    healthy.close = vi.fn(async () => {
      throw new Error("still locked");
    });
    await expect(pool.clearProfile("ct-plugin-auth")).rejects.toThrow("still locked");
    expect(launches.rm).not.toHaveBeenCalled();

    // Non-legacy suffix like ct-plugin-auth--proxy-qa is never deleted by clearProfile.
    const replaceable = makeContext();
    launches.persistent.mockResolvedValueOnce(replaceable as unknown as BrowserContext);
    await pool.contextFor("ct-plugin-auth");
    launches.readdir.mockResolvedValueOnce([
      "ct-plugin-auth",
      "ct-plugin-auth--proxy-qa",
      "ct-plugin-auth--proxy-0123456789ab",
    ]);
    await pool.clearProfile("ct-plugin-auth");
    expect(launches.rm).toHaveBeenCalledWith("/test/profiles/ct-plugin-auth--proxy-0123456789ab", {
      recursive: true,
      force: true,
    });
    expect(launches.rm).not.toHaveBeenCalledWith(
      "/test/profiles/ct-plugin-auth--proxy-qa",
      expect.anything(),
    );

    await pool.close();
    await expect(pool.clearProfile("ct-plugin-auth")).rejects.toThrow(
      "The preview browser is closed.",
    );
  });

  it("carries session cookies in memory across ct-plugin-auth proxy switches without persisting or leaking past clearProfile", async () => {
    const direct = Object.assign(makeContext(), {
      cookies: vi.fn(async () => [
        {
          name: "ESTSAUTH",
          value: "session-token-1",
          domain: ".login.microsoftonline.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
        },
        {
          name: "ESTSAUTHPERSISTENT",
          value: "persistent-token",
          domain: ".login.microsoftonline.com",
          path: "/",
          expires: 1_900_000_000,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
        },
      ]),
      addCookies: vi.fn(async () => {}),
    });
    const qaProxied = Object.assign(makeContext(), {
      cookies: vi.fn(async () => [
        {
          name: "ESTSAUTH",
          value: "session-token-rotated",
          domain: ".login.microsoftonline.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
        },
      ]),
      addCookies: vi.fn(async () => {}),
    });
    const uatProxied = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });
    const afterClear = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });

    launches.persistent
      .mockResolvedValueOnce(direct as unknown as BrowserContext)
      .mockResolvedValueOnce(qaProxied as unknown as BrowserContext)
      .mockResolvedValueOnce(uatProxied as unknown as BrowserContext)
      .mockResolvedValueOnce(afterClear as unknown as BrowserContext);

    const pool = new ServerBrowserContexts(options());

    // 1. Direct -> QA proxy carries only session cookies (expires === -1), not persistent ones.
    await pool.contextFor("ct-plugin-auth");
    await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
    expect(direct.cookies).toHaveBeenCalledTimes(1);
    expect(direct.close).toHaveBeenCalledTimes(1);
    expect(qaProxied.addCookies).toHaveBeenCalledExactlyOnceWith([
      {
        name: "ESTSAUTH",
        value: "session-token-1",
        domain: ".login.microsoftonline.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
    ]);

    // 2. QA proxy -> UAT proxy carries rotated session cookie.
    await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1082");
    expect(uatProxied.addCookies).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ name: "ESTSAUTH", value: "session-token-rotated" }),
    ]);

    // 3. clearProfile wipes carried session cookies so reopening starts clean.
    await pool.clearProfile("ct-plugin-auth");
    await pool.contextFor("ct-plugin-auth");
    expect(afterClear.addCookies).not.toHaveBeenCalled();

    await pool.close();
  });

  it("preserves carried session cookies across rapid A -> B -> C proxy switches when B is superseded before publishing", async () => {
    const ctxA = Object.assign(makeContext(), {
      cookies: vi.fn(async () => [
        {
          name: "ESTSAUTH",
          value: "from-A",
          domain: ".login.microsoftonline.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
        },
      ]),
      addCookies: vi.fn(async () => {}),
    });
    const ctxB = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });
    const ctxC = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });

    const launchB = Promise.withResolvers<BrowserContext>();
    const bStarted = Promise.withResolvers<void>();
    launches.persistent
      .mockResolvedValueOnce(ctxA as unknown as BrowserContext)
      .mockImplementationOnce(() => {
        bStarted.resolve();
        return launchB.promise;
      })
      .mockResolvedValueOnce(ctxC as unknown as BrowserContext);

    const pool = new ServerBrowserContexts(options());
    await pool.contextFor("ct-plugin-auth");

    const pB = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
    await bStarted.promise;
    const pC = pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1082");

    launchB.resolve(ctxB as unknown as BrowserContext);
    await expect(pB).rejects.toThrow("The preview browser context was replaced.");
    expect(await pC).toBe(ctxC);
    expect(ctxC.addCookies).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ name: "ESTSAUTH", value: "from-A" }),
    ]);

    await pool.close();
  });

  it("preserves CHIPS partitionKey, ignores expires=0, falls back per-cookie on batch error, and does not resurrect cookies after sign-out or concurrent clearProfile", async () => {
    const cookiesReadGate = Promise.withResolvers<void>();
    const ctx1 = Object.assign(makeContext(), {
      cookies: vi.fn(async () => [
        {
          name: "ESTSAUTH",
          value: "valid-session",
          domain: ".login.microsoftonline.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
        },
        {
          name: "CHIPS_SESS",
          value: "partitioned",
          domain: ".example.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None" as const,
          partitionKey: "https://app.example.com",
          _crHasCrossSiteAncestor: true,
        },
        {
          name: "EXPIRED_ZERO",
          value: "should-skip",
          domain: ".example.com",
          path: "/",
          expires: 0,
          httpOnly: false,
          secure: true,
          sameSite: "Lax" as const,
        },
      ]),
      addCookies: vi.fn(async () => {}),
    });
    const ctx2 = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []), // User signed out -> no session cookies remain
      addCookies: vi.fn(async (batch: ReadonlyArray<{ name: string }>) => {
        if (batch.length > 1) throw new Error("batch rejected");
      }),
    });
    const ctx3 = Object.assign(makeContext(), {
      cookies: vi.fn(async () => {
        await cookiesReadGate.promise;
        return [
          {
            name: "ESTSAUTH",
            value: "stale-during-clear",
            domain: ".login.microsoftonline.com",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: "None" as const,
          },
        ];
      }),
      addCookies: vi.fn(async () => {}),
    });
    const ctx4 = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });

    launches.persistent
      .mockResolvedValueOnce(ctx1 as unknown as BrowserContext)
      .mockResolvedValueOnce(ctx2 as unknown as BrowserContext)
      .mockResolvedValueOnce(ctx3 as unknown as BrowserContext)
      .mockResolvedValueOnce(ctx4 as unknown as BrowserContext);

    const pool = new ServerBrowserContexts(options());

    // 1. Batch addCookies failure falls back per-cookie, keeps partitionKey, and skips expires=0.
    await pool.contextFor("ct-plugin-auth");
    await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
    expect(ctx2.addCookies).toHaveBeenCalledTimes(3);
    expect(ctx2.addCookies).toHaveBeenNthCalledWith(2, [
      expect.objectContaining({ name: "ESTSAUTH", value: "valid-session", expires: -1 }),
    ]);
    expect(ctx2.addCookies).toHaveBeenNthCalledWith(3, [
      expect.objectContaining({
        name: "CHIPS_SESS",
        partitionKey: "https://app.example.com",
        _crHasCrossSiteAncestor: true,
      }),
    ]);

    // 2. Signed-out ctx2 (empty cookies) -> switching to ctx3 does not resurrect ctx1 cookies.
    await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1082");
    expect(ctx3.addCookies).not.toHaveBeenCalled();

    // 3. clearProfile racing with slow ctx3.cookies() during proxy switch must not write cookies back.
    const switchPromise = pool.contextFor("ct-plugin-auth");
    const clearPromise = pool.clearProfile("ct-plugin-auth");
    cookiesReadGate.resolve();
    await Promise.allSettled([switchPromise, clearPromise]);

    const afterClearCtx = Object.assign(makeContext(), {
      cookies: vi.fn(async () => []),
      addCookies: vi.fn(async () => {}),
    });
    launches.persistent.mockResolvedValueOnce(afterClearCtx as unknown as BrowserContext);
    await pool.contextFor("ct-plugin-auth");
    expect(afterClearCtx.addCookies).not.toHaveBeenCalled();

    await pool.close();
  });

  it("persists encrypted plugin-auth session cookies on dispose and restores on cold start when enabled", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ctx-auth-persist-"));
    try {
      const store1 = new AuthSessionCookieStore({ baseDir: tempDir, env: {} });
      await store1.setUserEnabled(true);

      const sessionCookie = {
        name: "ESTSAUTH",
        value: "persisted-across-restart",
        domain: ".login.microsoftonline.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "None" as const,
      };
      const firstCtx = Object.assign(makeContext(), {
        cookies: vi.fn(async () => [sessionCookie]),
        addCookies: vi.fn(async () => {}),
      });
      launches.persistent.mockResolvedValueOnce(firstCtx as unknown as BrowserContext);

      const pool1 = new ServerBrowserContexts({ ...options(), authSessionStore: store1 });
      await pool1.contextFor("ct-plugin-auth");
      // Dispose captures active session cookies to encrypted disk snapshot before closing.
      await pool1.close();
      expect((await store1.getSettings()).hasPersistedSession).toBe(true);

      // Simulate cold restart with a fresh ServerBrowserContexts and fresh store instance.
      const store2 = new AuthSessionCookieStore({ baseDir: tempDir, env: {} });
      const restartedCtx = Object.assign(makeContext(), {
        cookies: vi.fn(async () => [sessionCookie]),
        addCookies: vi.fn(async () => {}),
      });
      launches.persistent.mockResolvedValueOnce(restartedCtx as unknown as BrowserContext);

      const pool2 = new ServerBrowserContexts({ ...options(), authSessionStore: store2 });
      await pool2.contextFor("ct-plugin-auth");
      expect(restartedCtx.addCookies).toHaveBeenCalledWith([
        expect.objectContaining({
          name: "ESTSAUTH",
          value: "persisted-across-restart",
          expires: -1,
        }),
      ]);

      // Clearing profile deletes disk snapshot too.
      await pool2.clearProfile("ct-plugin-auth");
      expect((await store2.getSettings()).hasPersistedSession).toBe(false);
      await pool2.close();
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not resurrect disk cookies on hot proxy switch after sign-out, slow persist vs clear race, or derived profile clearAll", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ctx-auth-races-"));
    try {
      const store = new AuthSessionCookieStore({ baseDir: tempDir, env: {} });
      await store.setUserEnabled(true);

      const sessionCookie = {
        name: "ESTSAUTH",
        value: "initial-session",
        domain: ".login.microsoftonline.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "None" as const,
      };
      // Seed disk snapshot before starting.
      await store.save("ct-plugin-auth", [sessionCookie]);
      await store.save("ct-plugin-auth-qa", [sessionCookie]);

      // 1. Hot proxy switch after sign-out (empty cookies) must NOT fall back to disk even if save([]) fails.
      const saveSpy = vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk write failed"));
      const signedOutCtx = Object.assign(makeContext(), {
        cookies: vi.fn(async () => []),
        addCookies: vi.fn(async () => {}),
      });
      const switchedCtx = Object.assign(makeContext(), {
        cookies: vi.fn(async () => []),
        addCookies: vi.fn(async () => {}),
      });
      launches.persistent
        .mockResolvedValueOnce(signedOutCtx as unknown as BrowserContext)
        .mockResolvedValueOnce(switchedCtx as unknown as BrowserContext);

      const pool = new ServerBrowserContexts({ ...options(), authSessionStore: store });
      await pool.contextFor("ct-plugin-auth");
      await pool.contextFor("ct-plugin-auth", undefined, "socks5://127.0.0.1:1081");
      expect(switchedCtx.addCookies).not.toHaveBeenCalled();
      saveSpy.mockRestore();

      // 2. Slow persistSessionCookies racing with clearProfile must not resurrect cookies.
      const gate = Promise.withResolvers<void>();
      const slowQaCtx = Object.assign(makeContext(), {
        cookies: vi.fn(async () => {
          await gate.promise;
          return [sessionCookie];
        }),
        addCookies: vi.fn(async () => {}),
      });
      launches.persistent.mockResolvedValueOnce(slowQaCtx as unknown as BrowserContext);
      await pool.contextFor("ct-plugin-auth-qa");

      const persisting = pool.persistSessionCookies("ct-plugin-auth-qa");
      const clearingAll = pool.clearAllPluginAuthProfiles();
      gate.resolve();
      await Promise.all([persisting, clearingAll]);

      expect(slowQaCtx.close).toHaveBeenCalled();
      expect((await store.getSettings()).hasPersistedSession).toBe(false);
      await pool.close();
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });
});
