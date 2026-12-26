import { describe, expect, it, vi } from "vite-plus/test";
import type { BrowserContext } from "playwright-core";

import {
  inspectAndActOnAuthPage,
  runSilentAuthBrowserSession,
  validateSilentAuthInput,
} from "./SilentAuthBrowser.ts";

function makeElement(spec: {
  readonly tagName?: string;
  readonly type?: string;
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly innerText?: string;
  readonly testId?: string;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
}) {
  return {
    tagName: spec.tagName ?? "BUTTON",
    type: spec.type,
    id: spec.id,
    name: spec.name,
    value: spec.value,
    innerText: spec.innerText,
    textContent: spec.innerText,
    hidden: spec.hidden ?? false,
    disabled: spec.disabled ?? false,
    getAttribute: (attr: string) => (attr === "data-test-id" ? (spec.testId ?? null) : null),
    getBoundingClientRect: () => ({ width: 100, height: 32 }),
    click: spec.onClick ?? vi.fn(),
  };
}

describe("validateSilentAuthInput", () => {
  it("validates URL, runtime types, proxyServer, profileId namespace, and expectedHost", () => {
    expect(validateSilentAuthInput(null).ok).toBe(false);
    expect(validateSilentAuthInput([]).ok).toBe(false);
    expect(validateSilentAuthInput({ url: "file:///etc/passwd" }).ok).toBe(false);
    expect(validateSilentAuthInput({ url: "http://evil.com/auth" }).ok).toBe(false);
    expect(validateSilentAuthInput({ url: "http://localhost:8080/callback" }).ok).toBe(true);
    expect(validateSilentAuthInput({ url: "https://user:pass@kibana.example.com" }).ok).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        profileId: 123,
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        proxyServer: null,
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        expectedHost: ["kibana.example.com"],
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        autoClick: "unknown",
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        profileId: "default",
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        proxyServer: "socks5://127.0.0.1:99999",
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://kibana.example.com/cdn-cgi/access/cli?token=abc",
        autoClick: "cloudflare-access",
        expectedHost: "other.example.com",
      }).ok,
    ).toBe(false);

    const valid = validateSilentAuthInput({
      url: "https://kibana-qa.example.com/cdn-cgi/access/cli?token=abc",
      proxyServer: "socks5://127.0.0.1:1081",
      autoClick: "cloudflare-access",
      expectedHost: "kibana-qa.example.com",
      silentTimeoutMs: 120_000,
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.profileId).toBe("ct-plugin-auth");
      expect(valid.value.silentTimeoutMs).toBe(45_000);
    }
    const lowClamp = validateSilentAuthInput({
      url: "https://kibana-qa.example.com",
      silentTimeoutMs: 100,
    });
    expect(lowClamp.ok && lowClamp.value.silentTimeoutMs).toBe(3_000);
  });
});

describe("inspectAndActOnAuthPage", () => {
  const allowAll = {
    autoClick: "cloudflare-access" as const,
    expectedHost: "kibana-qa.example.com",
    allowAzureAccountClick: true,
    allowAzureKmsiClick: true,
    allowCfIdpClick: true,
    allowCfApproveClick: true,
  };

  it("clicks Cloudflare Access Approve only when exact expectedHost matches and rejects spoofed hosts", () => {
    const click = vi.fn();
    const approveBtn = makeElement({ innerText: "Approve", onClick: click });
    const matched = inspectAndActOnAuthPage(allowAll, {
      location: {
        protocol: "https:",
        hostname: "wonder.cloudflareaccess.com",
        pathname: "/cdn-cgi/access/cli",
      },
      document: {
        body: { innerText: "Access requested for kibana-qa.example.com" },
        querySelectorAll: () => [approveBtn],
      },
    });
    expect(matched).toEqual({ kind: "clicked", action: "clicked:approve" });
    expect(click).toHaveBeenCalledTimes(1);

    for (const spoofed of [
      "Access requested for sub.kibana-qa.example.com",
      "Access requested for kibana-qa.example.com.evil.com",
      "Access requested for kibana-prod.example.com",
    ]) {
      const spoofClick = vi.fn();
      const res = inspectAndActOnAuthPage(allowAll, {
        location: {
          protocol: "https:",
          hostname: "wonder.cloudflareaccess.com",
          pathname: "/cdn-cgi/access/cli",
        },
        document: {
          body: { innerText: spoofed },
          querySelectorAll: () => [makeElement({ innerText: "Approve", onClick: spoofClick })],
        },
      });
      expect(res).toEqual({ kind: "noop" });
      expect(spoofClick).not.toHaveBeenCalled();
    }
  });

  it("refuses clicks on non-allowlisted domains, non-HTTPS, or autoClick=none", () => {
    const click = vi.fn();
    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: { protocol: "https:", hostname: "evil.example.com", pathname: "/login" },
        document: {
          body: { innerText: "Access requested for kibana-qa.example.com" },
          querySelectorAll: () => [makeElement({ innerText: "Approve", onClick: click })],
        },
      }),
    ).toEqual({ kind: "noop" });
    expect(
      inspectAndActOnAuthPage(
        { ...allowAll, autoClick: "none" },
        {
          location: {
            protocol: "https:",
            hostname: "wonder.cloudflareaccess.com",
            pathname: "/cdn-cgi/access/cli",
          },
          document: {
            body: { innerText: "Access requested for kibana-qa.example.com" },
            querySelectorAll: () => [makeElement({ innerText: "Approve", onClick: click })],
          },
        },
      ),
    ).toEqual({ kind: "noop" });
    expect(click).not.toHaveBeenCalled();
  });

  it("clicks Azure AD button on Cloudflare Access sign-in chooser and detects success page", () => {
    const click = vi.fn();
    const res = inspectAndActOnAuthPage(allowAll, {
      location: { protocol: "https:", hostname: "wonder.cloudflareaccess.com", pathname: "/login" },
      document: {
        body: { innerText: "Sign in with your identity provider" },
        querySelectorAll: () => [makeElement({ innerText: "Azure AD", onClick: click })],
      },
    });
    expect(res).toEqual({ kind: "clicked", action: "clicked:azure-ad" });
    expect(click).toHaveBeenCalledTimes(1);

    const done = inspectAndActOnAuthPage(allowAll, {
      location: {
        protocol: "https:",
        hostname: "kibana-qa.example.com",
        pathname: "/cdn-cgi/access/cli",
      },
      document: {
        body: { innerText: "You have successfully authenticated. You may close this window." },
        querySelectorAll: () => [],
      },
    });
    expect(done).toEqual({ kind: "completed", reason: "access_approved" });
  });

  it("stops immediately on Microsoft password, email prompt, MFA, consent, or multiple-account screens", () => {
    const msLoc = {
      protocol: "https:",
      hostname: "login.microsoftonline.com",
      pathname: "/common/oauth2",
    };
    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: msLoc,
        document: {
          body: { innerText: "Enter password" },
          querySelectorAll: (sel) =>
            sel === "input" ? [makeElement({ tagName: "INPUT", type: "password" })] : [],
        },
      }),
    ).toEqual({ kind: "needs_interaction", reason: "password_required" });

    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: msLoc,
        document: {
          body: { innerText: "Sign in" },
          querySelectorAll: (sel) =>
            sel === "input"
              ? [makeElement({ tagName: "INPUT", type: "email", name: "loginfmt" })]
              : [],
        },
      }),
    ).toEqual({ kind: "needs_interaction", reason: "password_required" });

    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: msLoc,
        document: {
          body: { innerText: "Approve sign in request in your Authenticator app" },
          querySelectorAll: () => [],
        },
      }),
    ).toEqual({ kind: "needs_interaction", reason: "mfa_required" });

    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: msLoc,
        document: {
          body: { innerText: "Permissions requested by app" },
          querySelectorAll: () => [],
        },
      }),
    ).toEqual({ kind: "needs_interaction", reason: "consent_required" });

    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: msLoc,
        document: {
          body: { innerText: "Pick an account" },
          querySelectorAll: (sel) =>
            sel.includes("tilesHolder")
              ? [
                  makeElement({ testId: "gilmore@wonder.com", innerText: "gilmore@wonder.com" }),
                  makeElement({ testId: "menu@wonder.com", innerText: "menu@wonder.com" }),
                ]
              : [],
        },
      }),
    ).toEqual({ kind: "needs_interaction", reason: "multiple_accounts" });

    // When captureCookies is active, completion text alone must NOT finish early without cookies.
    expect(
      inspectAndActOnAuthPage(
        { ...allowAll, skipCompletionText: true },
        {
          location: {
            protocol: "https:",
            hostname: "wonder.cloudflareaccess.com",
            pathname: "/warp",
          },
          document: {
            body: { innerText: "You have successfully authenticated. You may close this window." },
            querySelectorAll: () => [],
          },
        },
      ),
    ).toEqual({ kind: "noop" });
  });

  it("auto-clicks single Microsoft account tile (excluding otherTile and overflow menu button) and KMSI Yes/是", () => {
    const accountClick = vi.fn();
    const overflowMenuBtn = {
      ...makeElement({ innerText: "⋯", testId: "tileMenu" }),
      getAttribute: (attr: string) =>
        attr === "aria-haspopup" ? "menu" : attr === "aria-label" ? "More options" : null,
    };
    const innerTable = makeElement({ innerText: "linas@wonder.com" });
    const outerTile = {
      ...makeElement({
        innerText: "linas@wonder.com",
        testId: "linas@wonder.com",
        onClick: accountClick,
      }),
      contains: (other: unknown) => other === innerTable,
    };
    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: {
          protocol: "https:",
          hostname: "login.microsoftonline.com",
          pathname: "/common",
        },
        document: {
          body: { innerText: "Pick an account" },
          querySelectorAll: (sel) =>
            sel.includes("tilesHolder")
              ? [
                  outerTile,
                  innerTable,
                  overflowMenuBtn,
                  makeElement({ testId: "otherTile", innerText: "Other" }),
                ]
              : [],
        },
      }),
    ).toEqual({ kind: "clicked", action: "clicked:azure-account" });
    expect(accountClick).toHaveBeenCalledTimes(1);

    const kmsiClick = vi.fn();
    expect(
      inspectAndActOnAuthPage(allowAll, {
        location: { protocol: "https:", hostname: "login.microsoftonline.com", pathname: "/kmsi" },
        document: {
          body: { innerText: "保持登录状态?" },
          querySelectorAll: (sel) =>
            sel.includes("#idSIButton9")
              ? [makeElement({ tagName: "INPUT", value: "是", onClick: kmsiClick })]
              : [],
        },
      }),
    ).toEqual({ kind: "clicked", action: "clicked:azure-kmsi" });
    expect(kmsiClick).toHaveBeenCalledTimes(1);
  });
});

describe("runSilentAuthBrowserSession", () => {
  it("runs silent clicks, completes, and always closes the temporary page", async () => {
    const pageClose = vi.fn(async () => {});
    const evalResults = [
      { kind: "clicked", action: "clicked:azure-ad" },
      { kind: "clicked", action: "clicked:approve" },
      { kind: "completed", reason: "access_approved" },
    ];
    let idx = 0;
    const fakePage = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      goto: vi.fn(async () => null),
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(async () => evalResults[Math.min(idx++, evalResults.length - 1)]),
      close: pageClose,
    };
    const fakeContext = {
      newPage: vi.fn(async () => fakePage),
      newCDPSession: vi.fn(async () => ({ detach: vi.fn(async () => {}) })),
    } as unknown as BrowserContext;

    const validated = validateSilentAuthInput({
      url: "https://kibana-qa.example.com/cdn-cgi/access/cli?token=abc",
      proxyServer: "socks5://127.0.0.1:1081",
      autoClick: "cloudflare-access",
      expectedHost: "kibana-qa.example.com",
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const result = await runSilentAuthBrowserSession({
      contexts: { contextFor: vi.fn(async () => fakeContext) },
      host: { platform: "linux", arch: "arm64" },
      input: validated.value,
      grantPermissions: vi.fn(async () => {}),
      presentChrome: vi.fn(async () => {}),
      pollIntervalMs: 1,
    });

    expect(result.status).toBe("completed");
    expect(result.reason).toBe("access_approved");
    expect(result.actionsTaken).toEqual(["clicked:azure-ad", "clicked:approve"]);
    expect(pageClose).toHaveBeenCalledTimes(1);
  });

  it("reports browser_unavailable when contextFor throws and aborts cleanly when evaluate hangs", async () => {
    const validated = validateSilentAuthInput({
      url: "https://kibana-qa.example.com/cdn-cgi/access/cli?token=abc",
      autoClick: "cloudflare-access",
      expectedHost: "kibana-qa.example.com",
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const unavailable = await runSilentAuthBrowserSession({
      contexts: { contextFor: vi.fn(async () => Promise.reject(new Error("chromium missing"))) },
      host: { platform: "linux", arch: "arm64" },
      input: validated.value,
    });
    expect(unavailable.reason).toBe("browser_unavailable");

    const pageClose = vi.fn(async () => {});
    const controller = new AbortController();
    const hangingPage = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      goto: vi.fn(async () => null),
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(
        () =>
          new Promise(() => {
            controller.abort();
          }),
      ),
      close: pageClose,
    };
    const fakeContext = {
      newPage: vi.fn(async () => hangingPage),
      newCDPSession: vi.fn(async () => ({ detach: vi.fn(async () => {}) })),
    } as unknown as BrowserContext;

    const aborted = await runSilentAuthBrowserSession({
      contexts: { contextFor: vi.fn(async () => fakeContext) },
      host: { platform: "linux", arch: "arm64" },
      input: validated.value,
      signal: controller.signal,
      grantPermissions: vi.fn(async () => {}),
      presentChrome: vi.fn(async () => {}),
      pollIntervalMs: 1,
    });
    expect(aborted.reason).toBe("aborted");
    expect(pageClose).toHaveBeenCalledTimes(1);
  });

  it("validates captureCookies and captures fresh origin-scoped cookies while skipping stale ignoreValues", async () => {
    expect(
      validateSilentAuthInput({
        url: "https://bo-qa.example.com/login",
        captureCookies: { names: [] },
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://bo-qa.example.com/login",
        captureCookies: { names: ["__proto__"] },
      }).ok,
    ).toBe(false);
    expect(
      validateSilentAuthInput({
        url: "https://bo-qa.example.com/login",
        captureCookies: { names: ["bad name;"] },
      }).ok,
    ).toBe(false);

    const validated = validateSilentAuthInput({
      url: "https://bo-qa.example.com/login",
      autoClick: "azure-single-account",
      captureCookies: {
        names: ["SessionId"],
        ignoreValues: ["stale-session-1"],
      },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const urls = [
      "https://login.microsoftonline.com/common/oauth2/authorize",
      "https://bo-qa.example.com/",
      "https://bo-qa.example.com/",
    ];
    let urlStep = 0;
    let cookieStep = 0;
    const pageClose = vi.fn(async () => {});
    const fakePage = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      goto: vi.fn(async () => null),
      isClosed: vi.fn(() => false),
      url: vi.fn(() => urls[Math.min(urlStep++, urls.length - 1)]!),
      evaluate: vi.fn(async () => ({ kind: "noop" as const })),
      close: pageClose,
    };
    const fakeContext = {
      newPage: vi.fn(async () => fakePage),
      newCDPSession: vi.fn(async () => ({ detach: vi.fn(async () => {}) })),
      cookies: vi.fn(async () => {
        cookieStep += 1;
        if (cookieStep === 1) {
          // Stale cookie + parent host-only cookie must both be skipped.
          return [
            {
              name: "SessionId",
              value: "stale-session-1",
              domain: "bo-qa.example.com",
              path: "/",
              expires: -1,
              secure: true,
            },
            {
              name: "SessionId",
              value: "parent-host-only",
              domain: "example.com",
              path: "/",
              expires: -1,
              secure: true,
            },
          ];
        }
        return [
          {
            name: "SessionId",
            value: "fresh-session-2",
            domain: "bo-qa.example.com",
            path: "/",
            expires: -1,
            secure: true,
          },
        ];
      }),
    } as unknown as BrowserContext;

    const result = await runSilentAuthBrowserSession({
      contexts: { contextFor: vi.fn(async () => fakeContext) },
      host: { platform: "linux", arch: "arm64" },
      input: validated.value,
      grantPermissions: vi.fn(async () => {}),
      presentChrome: vi.fn(async () => {}),
      pollIntervalMs: 1,
    });
    expect(result.status).toBe("completed");
    expect(result.reason).toBe("cookies_captured");
    expect(result.cookies).toEqual({ SessionId: "fresh-session-2" });
    expect(pageClose).toHaveBeenCalledTimes(1);
  });

  it("detects loopback OAuth callback completion in azure-single-account mode and ignores failure text", () => {
    const azureMode = {
      autoClick: "azure-single-account" as const,
      expectedHost: undefined,
      allowAzureAccountClick: true,
      allowAzureKmsiClick: true,
      allowCfIdpClick: false,
      allowCfApproveClick: false,
    };
    expect(
      inspectAndActOnAuthPage(azureMode, {
        location: { protocol: "http:", hostname: "localhost", pathname: "/" },
        document: {
          body: { innerText: "You have logged into Microsoft Azure! You can close this window." },
          querySelectorAll: () => [],
        },
      }),
    ).toEqual({ kind: "completed", reason: "callback_completed" });

    expect(
      inspectAndActOnAuthPage(azureMode, {
        location: { protocol: "http:", hostname: "127.0.0.1", pathname: "/redirect" },
        document: {
          body: { innerText: "Authentication failed. Please try again." },
          querySelectorAll: () => [],
        },
      }),
    ).toEqual({ kind: "noop" });

    expect(
      inspectAndActOnAuthPage(azureMode, {
        location: { protocol: "http:", hostname: "evil.example.com", pathname: "/" },
        document: {
          body: { innerText: "You have signed in. You may close this window." },
          querySelectorAll: () => [],
        },
      }),
    ).toEqual({ kind: "noop" });
  });
});
