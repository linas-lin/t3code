// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Owns Playwright page polling outside the Effect runtime.
import type { BrowserContext, Page } from "playwright-core";
import * as Function from "effect/Function";

import { selectAuthOriginCookies } from "./AuthOriginCookies.ts";
import {
  grantPreviewPermissions,
  presentAsChrome,
  type ServerBrowserContexts,
} from "./ServerBrowserContexts.ts";

export type SilentAuthAutoClickMode = "none" | "cloudflare-access" | "azure-single-account";

export type SilentAuthStatus = "completed" | "needs_interaction";

export type SilentAuthReason =
  | "access_approved"
  | "callback_completed"
  | "cookies_captured"
  | "password_required"
  | "mfa_required"
  | "consent_required"
  | "multiple_accounts"
  | "interactive_session_active"
  | "browser_unavailable"
  | "timeout"
  | "aborted"
  | "navigation_failed";

export interface SilentAuthCaptureCookiesInput {
  readonly names: ReadonlyArray<string>;
  readonly ignoreValues?: ReadonlyArray<string> | undefined;
}

export interface SilentAuthBrowserInput {
  readonly url: string;
  readonly proxyServer?: string | undefined;
  readonly profileId?: string | undefined;
  readonly autoClick?: SilentAuthAutoClickMode | undefined;
  readonly expectedHost?: string | undefined;
  readonly silentTimeoutMs?: number | undefined;
  readonly captureCookies?: SilentAuthCaptureCookiesInput | undefined;
}

export interface SilentAuthBrowserResult {
  readonly status: SilentAuthStatus;
  readonly reason: SilentAuthReason;
  readonly actionsTaken: ReadonlyArray<string>;
  readonly elapsedMs: number;
  readonly cookies?: Readonly<Record<string, string>> | undefined;
}

export interface ValidatedSilentAuthCaptureCookies {
  readonly names: ReadonlySet<string>;
  readonly ignoreValues: ReadonlySet<string>;
}

export interface ValidatedSilentAuthInput {
  readonly url: string;
  readonly proxyServer: string | undefined;
  readonly profileId: string;
  readonly autoClick: SilentAuthAutoClickMode;
  readonly expectedHost: string | undefined;
  readonly silentTimeoutMs: number;
  readonly captureCookies: ValidatedSilentAuthCaptureCookies | undefined;
}

const DEFAULT_AUTH_PROFILE_ID = "ct-plugin-auth";
const SAFE_AUTH_PROFILE_ID_RE = /^ct-plugin-auth(?:-[a-z0-9_-]{1,40})?$/;
const SAFE_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const MAX_CAPTURE_COOKIE_NAMES = 16;
const MAX_IGNORE_COOKIE_VALUES = 16;
const MAX_IGNORE_COOKIE_VALUE_LEN = 4_096;
const MIN_SILENT_TIMEOUT_MS = 3_000;
const MAX_SILENT_TIMEOUT_MS = 45_000;
const DEFAULT_SILENT_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 500;
const CLICK_DEBOUNCE_MS = 3_000;
const NAVIGATION_TIMEOUT_MS = 15_000;
const EVALUATE_TIMEOUT_MS = 5_000;

function validateProxyServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx <= 0 || /[\s@/?#]/.test(trimmed.slice(schemeIdx + 3))) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "socks5:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname && parsed.pathname !== "/") return null;
  if (!parsed.port || !/^\d{1,5}$/.test(parsed.port)) return null;
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = parsed.hostname;
  if (!host || host === "." || host === ".." || host.includes("..")) return null;
  return trimmed;
}

export function validateSilentAuthInput(
  rawInput: unknown,
):
  | { readonly ok: true; readonly value: ValidatedSilentAuthInput }
  | { readonly ok: false; readonly error: string } {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { ok: false, error: "Expected a JSON object body." };
  }
  const raw = rawInput as Record<string, unknown>;
  const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!rawUrl || rawUrl.length > 2_048) {
    return { ok: false, error: "url must be a non-empty http(s) URL up to 2048 characters." };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: "url is not a valid URL." };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: "url must not contain embedded credentials." };
  }
  const allowedScheme =
    parsedUrl.protocol === "https:" ||
    (parsedUrl.protocol === "http:" &&
      (parsedUrl.hostname === "localhost" || parsedUrl.hostname === "127.0.0.1"));
  if (!allowedScheme) {
    return { ok: false, error: "url must use https (or http on localhost/127.0.0.1)." };
  }

  let profileId = DEFAULT_AUTH_PROFILE_ID;
  if (raw.profileId !== undefined) {
    if (typeof raw.profileId !== "string") {
      return { ok: false, error: "profileId must be a string." };
    }
    const candidate = raw.profileId.trim();
    if (candidate.length > 0) {
      if (!SAFE_AUTH_PROFILE_ID_RE.test(candidate)) {
        return { ok: false, error: "profileId must be within the ct-plugin-auth namespace." };
      }
      profileId = candidate;
    }
  }

  let proxyServer: string | undefined;
  if (raw.proxyServer !== undefined) {
    if (typeof raw.proxyServer !== "string") {
      return { ok: false, error: "proxyServer must be a string." };
    }
    const trimmedProxy = raw.proxyServer.trim();
    if (trimmedProxy.length > 0) {
      const validated = validateProxyServer(trimmedProxy);
      if (!validated) {
        return {
          ok: false,
          error: "proxyServer must be a valid socks5://host:port or http://host:port URL.",
        };
      }
      proxyServer = validated;
    }
  }

  let autoClick: SilentAuthAutoClickMode = "none";
  if (raw.autoClick !== undefined) {
    if (
      raw.autoClick !== "none" &&
      raw.autoClick !== "cloudflare-access" &&
      raw.autoClick !== "azure-single-account"
    ) {
      return {
        ok: false,
        error: "autoClick must be one of none, cloudflare-access, azure-single-account.",
      };
    }
    autoClick = raw.autoClick;
  }

  let expectedHost: string | undefined;
  if (raw.expectedHost !== undefined) {
    if (typeof raw.expectedHost !== "string") {
      return { ok: false, error: "expectedHost must be a string." };
    }
    const trimmedHost = raw.expectedHost.trim().toLowerCase();
    if (trimmedHost.length > 0) {
      expectedHost = trimmedHost;
    }
  }
  if (autoClick === "cloudflare-access") {
    if (!expectedHost || parsedUrl.hostname.toLowerCase() !== expectedHost) {
      return {
        ok: false,
        error: "cloudflare-access mode requires expectedHost matching the authorization URL host.",
      };
    }
  }

  let silentTimeoutMs = DEFAULT_SILENT_TIMEOUT_MS;
  if (raw.silentTimeoutMs !== undefined) {
    if (typeof raw.silentTimeoutMs !== "number" || !Number.isFinite(raw.silentTimeoutMs)) {
      return { ok: false, error: "silentTimeoutMs must be a finite number." };
    }
    silentTimeoutMs = Math.min(
      MAX_SILENT_TIMEOUT_MS,
      Math.max(MIN_SILENT_TIMEOUT_MS, Math.round(raw.silentTimeoutMs)),
    );
  }

  let captureCookies: ValidatedSilentAuthCaptureCookies | undefined;
  if (raw.captureCookies !== undefined) {
    if (
      raw.captureCookies === null ||
      typeof raw.captureCookies !== "object" ||
      Array.isArray(raw.captureCookies)
    ) {
      return { ok: false, error: "captureCookies must be an object." };
    }
    const rawCapture = raw.captureCookies as Record<string, unknown>;
    if (!Array.isArray(rawCapture.names) || rawCapture.names.length === 0) {
      return {
        ok: false,
        error: "captureCookies.names must be a non-empty array of cookie names.",
      };
    }
    if (rawCapture.names.length > MAX_CAPTURE_COOKIE_NAMES) {
      return {
        ok: false,
        error: `captureCookies.names must contain at most ${MAX_CAPTURE_COOKIE_NAMES} entries.`,
      };
    }
    const names = new Set<string>();
    for (const rawName of rawCapture.names) {
      if (typeof rawName !== "string") {
        return { ok: false, error: "captureCookies.names must contain strings." };
      }
      const trimmedName = rawName.trim();
      if (
        !SAFE_COOKIE_NAME_RE.test(trimmedName) ||
        trimmedName === "__proto__" ||
        trimmedName === "constructor" ||
        trimmedName === "prototype"
      ) {
        return { ok: false, error: "captureCookies.names contains an invalid cookie name." };
      }
      names.add(trimmedName);
    }

    const ignoreValues = new Set<string>();
    if (rawCapture.ignoreValues !== undefined) {
      if (!Array.isArray(rawCapture.ignoreValues)) {
        return { ok: false, error: "captureCookies.ignoreValues must be an array of strings." };
      }
      if (rawCapture.ignoreValues.length > MAX_IGNORE_COOKIE_VALUES) {
        return {
          ok: false,
          error: `captureCookies.ignoreValues must contain at most ${MAX_IGNORE_COOKIE_VALUES} entries.`,
        };
      }
      for (const rawIgnore of rawCapture.ignoreValues) {
        if (typeof rawIgnore !== "string" || rawIgnore.length > MAX_IGNORE_COOKIE_VALUE_LEN) {
          return {
            ok: false,
            error: "captureCookies.ignoreValues must contain strings within the size limit.",
          };
        }
        if (rawIgnore.length > 0) {
          ignoreValues.add(rawIgnore);
        }
      }
    }
    captureCookies = { names, ignoreValues };
  }

  return {
    ok: true,
    value: {
      url: parsedUrl.toString(),
      proxyServer,
      profileId,
      autoClick,
      expectedHost,
      silentTimeoutMs,
      captureCookies,
    },
  };
}

export interface PageInspectionResult {
  readonly kind: "noop" | "clicked" | "completed" | "needs_interaction";
  readonly action?: string;
  readonly reason?: SilentAuthReason;
}

interface DomElementLike {
  readonly disabled?: boolean | undefined;
  readonly hidden?: boolean | undefined;
  readonly tagName?: string | undefined;
  readonly type?: string | undefined;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly value?: string | undefined;
  readonly innerText?: string | undefined;
  readonly textContent?: string | undefined;
  getAttribute?(name: string): string | null;
  getBoundingClientRect?(): { readonly width: number; readonly height: number };
  contains?(other: unknown): boolean;
  click(): void;
}

interface PageEvalEnv {
  readonly location?: {
    readonly protocol?: string;
    readonly hostname?: string;
    readonly pathname?: string;
  };
  readonly document?: {
    readonly body?: { readonly innerText?: string; readonly textContent?: string } | null;
    querySelectorAll(selector: string): ArrayLike<DomElementLike>;
  };
  getComputedStyle?(el: unknown): {
    readonly display?: string;
    readonly visibility?: string;
    readonly opacity?: string;
  };
}

/**
 * Pure page inspector executed inside the headless auth browser on strictly allowlisted domains.
 * Detects password/MFA/consent/email screens immediately and performs only allowlisted clicks.
 */
export function inspectAndActOnAuthPage(
  params: {
    readonly autoClick: SilentAuthAutoClickMode;
    readonly expectedHost: string | undefined;
    readonly allowAzureAccountClick: boolean;
    readonly allowAzureKmsiClick: boolean;
    readonly allowCfIdpClick: boolean;
    readonly allowCfApproveClick: boolean;
    readonly skipCompletionText?: boolean;
  },
  env: PageEvalEnv = globalThis as unknown as PageEvalEnv,
): PageInspectionResult {
  const loc = env?.location;
  const doc = env?.document;
  if (!loc || !doc || !doc.body) return { kind: "noop" };

  const hostname = String(loc.hostname ?? "").toLowerCase();
  const pathname = String(loc.pathname ?? "");
  const bodyText = String(doc.body.innerText ?? doc.body.textContent ?? "");

  // 0. Loopback OAuth callback completion page (e.g. Azure CLI / MongoDB OIDC local redirect server).
  // Never clicks anything on HTTP; only observes completion text to exit early cleanly.
  if (loc.protocol === "http:") {
    if (
      params.autoClick === "azure-single-account" &&
      (hostname === "localhost" || hostname === "127.0.0.1")
    ) {
      const hasFailure =
        /authentication failed|sign[- ]?in failed|login failed|error occurred|something went wrong|access denied|aadsts\d+|invalid_grant|unauthorized/i.test(
          bodyText,
        );
      const hasSuccess =
        /you have logged into microsoft azure|you have signed in|authentication succeeded|authentication complete|you (?:may|can)(?: now)? close this window|授权成功|登录已完成/i.test(
          bodyText,
        );
      if (hasSuccess && !hasFailure) {
        return { kind: "completed", reason: "callback_completed" };
      }
    }
    return { kind: "noop" };
  }

  if (loc.protocol !== "https:") return { kind: "noop" };

  const isVisible = (el: DomElementLike | undefined): el is DomElementLike => {
    if (!el || el.disabled || el.hidden) return false;
    if (typeof el.getAttribute === "function") {
      if (
        el.getAttribute("aria-hidden") === "true" ||
        el.getAttribute("aria-disabled") === "true"
      ) {
        return false;
      }
    }
    if (typeof env.getComputedStyle === "function") {
      const style = env.getComputedStyle(el);
      if (
        style &&
        (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      ) {
        return false;
      }
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return false;
    }
    return true;
  };

  const labelOf = (el: DomElementLike): string => {
    const raw =
      String(el.tagName ?? "").toUpperCase() === "INPUT"
        ? (el.value ?? "")
        : (el.innerText ?? el.textContent ?? "");
    return String(raw).replace(/\s+/g, " ").trim();
  };

  // 1. Microsoft Entra ID / Azure AD domain
  const isMicrosoftLogin =
    hostname === "login.microsoftonline.com" || hostname === "login.live.com";
  if (isMicrosoftLogin) {
    const visibleInputs = Array.from(doc.querySelectorAll("input")).filter(isVisible);
    const hasPasswordInput = visibleInputs.some(
      (el) => String(el.type ?? "").toLowerCase() === "password",
    );
    if (hasPasswordInput) {
      return { kind: "needs_interaction", reason: "password_required" };
    }
    const hasOtpInput = visibleInputs.some((el) => {
      const name = String(el.name ?? "").toLowerCase();
      const id = String(el.id ?? "").toLowerCase();
      return name === "otc" || id.includes("saotcc") || id.includes("otc");
    });
    const hasDisplaySign = Array.from(
      doc.querySelectorAll("#idRichContext_DisplaySign, #idDiv_SAOTCAS_Title, #idDiv_SAOTCS_Title"),
    ).some(isVisible);
    if (
      hasOtpInput ||
      hasDisplaySign ||
      /approve sign in request|enter the code|verify your identity|two-step verification|open your authenticator/i.test(
        bodyText,
      )
    ) {
      return { kind: "needs_interaction", reason: "mfa_required" };
    }

    const hasConsent =
      /permissions requested/i.test(bodyText) ||
      Array.from(doc.querySelectorAll("#idBtn_Accept")).some(isVisible);
    if (hasConsent) {
      return { kind: "needs_interaction", reason: "consent_required" };
    }

    if (params.autoClick === "cloudflare-access" || params.autoClick === "azure-single-account") {
      const rawAccountCandidates = Array.from(
        doc.querySelectorAll(
          '#tilesHolder [role="button"][data-test-id], #tilesHolder .table[role="button"]',
        ),
      )
        .filter(isVisible)
        .filter((el) => {
          const id = String(el.id ?? "").toLowerCase();
          const testId =
            typeof el.getAttribute === "function"
              ? String(el.getAttribute("data-test-id") ?? "").toLowerCase()
              : "";
          const ariaLabel =
            typeof el.getAttribute === "function"
              ? String(el.getAttribute("aria-label") ?? "").toLowerCase()
              : "";
          const hasPopup =
            typeof el.getAttribute === "function"
              ? String(el.getAttribute("aria-haspopup") ?? "").toLowerCase()
              : "";
          const label = labelOf(el);
          // Exclude Microsoft's "Use another account" tile and the per-tile "⋯" overflow menu button.
          // Real Entra ID account tiles carry the user's UPN/email in `data-test-id` (contains `@`),
          // so never match menu keywords against email strings (e.g. `gilmore@` contains `more`).
          if (hasPopup === "menu" || hasPopup === "true" || hasPopup === "listbox") return false;
          const isEmailTestId = testId.includes("@");
          const menuTokenRe =
            /(?:^|[-_])(?:othertile|tilemenu|menu|more|options|forget|remove)(?:$|[-_])/i;
          if (!isEmailTestId && (menuTokenRe.test(id) || menuTokenRe.test(testId))) return false;
          if (
            !ariaLabel.includes("@") &&
            /^(?:more options|menu|forget|remove|use another account|更多选项|使用其他账[户号])/i.test(
              ariaLabel,
            )
          ) {
            return false;
          }
          if (!label || /^[\s.·•…⋯⋮]+$/.test(label)) return false;
          if (
            /use another account|sign in with another|more options|使用其他账[户号]|更多选项/i.test(
              label,
            )
          ) {
            return false;
          }
          return true;
        });
      // Deduplicate nested elements (e.g. a tile container and its inner `.table[role="button"]`).
      const accountTiles = rawAccountCandidates.filter(
        (el) =>
          !rawAccountCandidates.some(
            (other) => other !== el && typeof other.contains === "function" && other.contains(el),
          ),
      );
      if (accountTiles.length > 1) {
        return { kind: "needs_interaction", reason: "multiple_accounts" };
      }
      if (accountTiles.length === 1 && params.allowAzureAccountClick) {
        accountTiles[0]!.click();
        return { kind: "clicked", action: "clicked:azure-account" };
      }

      const isKmsi =
        /stay signed in\?|保持登录状态/i.test(bodyText) ||
        Array.from(doc.querySelectorAll("#KmsiDescription")).some(isVisible);
      if (isKmsi && params.allowAzureKmsiClick) {
        const yesButtons = Array.from(
          doc.querySelectorAll('#idSIButton9, input[type="submit"], button[type="submit"]'),
        )
          .filter(isVisible)
          .filter((el) => /^(?:yes|是)$/i.test(labelOf(el)));
        if (yesButtons.length === 1) {
          yesButtons[0]!.click();
          return { kind: "clicked", action: "clicked:azure-kmsi" };
        }
      }
    }

    // First-time sign-in email prompt (no signed-in session): fail fast instead of waiting out timeout.
    const hasEmailInput = visibleInputs.some((el) => {
      const type = String(el.type ?? "").toLowerCase();
      const name = String(el.name ?? "").toLowerCase();
      return type === "email" || name === "loginfmt";
    });
    if (hasEmailInput) {
      return { kind: "needs_interaction", reason: "password_required" };
    }

    return { kind: "noop" };
  }

  // 2. Cloudflare Access allowlisted domains (only in cloudflare-access mode)
  if (params.autoClick !== "cloudflare-access") {
    return { kind: "noop" };
  }
  const isCfAccess = hostname.endsWith(".cloudflareaccess.com");
  const expectedHost = params.expectedHost?.toLowerCase() ?? "";
  const isTargetCli =
    Boolean(expectedHost) &&
    hostname === expectedHost &&
    (pathname === "/cdn-cgi/access/cli" || pathname.startsWith("/cdn-cgi/access/cli/"));
  if (!isCfAccess && !isTargetCli) {
    return { kind: "noop" };
  }

  if (
    !params.skipCompletionText &&
    !/access requested/i.test(bodyText) &&
    /you have successfully authenticated|token transferred|you may close this window|successfully logged in/i.test(
      bodyText,
    )
  ) {
    return { kind: "completed", reason: "access_approved" };
  }

  const buttons = Array.from(
    doc.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"]'),
  ).filter(isVisible);

  if (/access requested/i.test(bodyText) && expectedHost) {
    const escaped = expectedHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hostPattern = new RegExp(
      `(?:^|[^a-z0-9._-])${escaped}(?=$|[^a-z0-9._-]|\\.(?=$|[^a-z0-9._-]))`,
      "i",
    );
    if (!hostPattern.test(bodyText)) {
      return { kind: "noop" };
    }
    const approve = buttons.filter((el) => /^approve$/i.test(labelOf(el)));
    if (approve.length === 1 && params.allowCfApproveClick) {
      approve[0]!.click();
      return { kind: "clicked", action: "clicked:approve" };
    }
    return { kind: "noop" };
  }

  if (isCfAccess && /(?:sign in with|log in to)/i.test(bodyText)) {
    const idp = buttons.filter((el) => /azure\s*ad/i.test(labelOf(el)));
    if (idp.length === 1 && params.allowCfIdpClick) {
      idp[0]!.click();
      return { kind: "clicked", action: "clicked:azure-ad" };
    }
  }

  return { kind: "noop" };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fallback: T,
): Promise<{ readonly settled: boolean; readonly value: T }> {
  if (signal?.aborted) {
    void promise.catch(Function.constVoid);
    return { settled: false, value: fallback };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ settled: true, value }),
        () => ({ settled: false, value: fallback }),
      ),
      new Promise<{ readonly settled: boolean; readonly value: T }>((resolve) => {
        timer = setTimeout(
          () => resolve({ settled: false, value: fallback }),
          Math.max(1, timeoutMs),
        );
        if (signal) {
          onAbort = () => resolve({ settled: false, value: fallback });
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function runSilentAuthBrowserSession(params: {
  readonly contexts: Pick<ServerBrowserContexts, "contextFor"> & {
    readonly persistSessionCookies?: (profileId: string) => Promise<void>;
  };
  readonly host: { readonly platform: NodeJS.Platform; readonly arch: string };
  readonly input: ValidatedSilentAuthInput;
  readonly signal?: AbortSignal | undefined;
  readonly grantPermissions?: typeof grantPreviewPermissions;
  readonly presentChrome?: typeof presentAsChrome;
  readonly pollIntervalMs?: number;
}): Promise<SilentAuthBrowserResult> {
  const startedAt = Date.now();
  const {
    contexts,
    host,
    input,
    signal,
    grantPermissions = grantPreviewPermissions,
    presentChrome = presentAsChrome,
    pollIntervalMs = POLL_INTERVAL_MS,
  } = params;
  const actionsTaken: string[] = [];
  const lastClickedAt = new Map<string, number>();

  if (signal?.aborted) {
    return { status: "needs_interaction", reason: "aborted", actionsTaken, elapsedMs: 0 };
  }

  let context: BrowserContext;
  try {
    context = await contexts.contextFor(input.profileId, undefined, input.proxyServer);
  } catch {
    return {
      status: "needs_interaction",
      reason: signal?.aborted ? "aborted" : "browser_unavailable",
      actionsTaken,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (signal?.aborted) {
    return {
      status: "needs_interaction",
      reason: "aborted",
      actionsTaken,
      elapsedMs: Date.now() - startedAt,
    };
  }

  let page: Page | undefined;
  try {
    const newPageRace = await raceWithAbortAndTimeout<Page | undefined>(
      context.newPage(),
      Math.min(NAVIGATION_TIMEOUT_MS, input.silentTimeoutMs),
      signal,
      undefined,
    );
    if (signal?.aborted) {
      return {
        status: "needs_interaction",
        reason: "aborted",
        actionsTaken,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (!newPageRace.settled || !newPageRace.value) {
      return {
        status: "needs_interaction",
        reason: "navigation_failed",
        actionsTaken,
        elapsedMs: Date.now() - startedAt,
      };
    }
    page = newPageRace.value;
    page.setDefaultTimeout?.(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout?.(NAVIGATION_TIMEOUT_MS);

    await grantPermissions(context, page).catch(Function.constVoid);
    const cdp = await context.newCDPSession(page).catch(() => undefined);
    if (cdp) {
      await presentChrome(cdp, host).catch(Function.constVoid);
      await cdp.detach().catch(Function.constVoid);
    }

    const initialOrigin = new URL(input.url).origin;
    const navTimeout = Math.min(NAVIGATION_TIMEOUT_MS, input.silentTimeoutMs);
    const navRace = await raceWithAbortAndTimeout(
      page.goto(input.url, { waitUntil: "domcontentloaded", timeout: navTimeout }),
      navTimeout,
      signal,
      null,
    );
    if (signal?.aborted) {
      return {
        status: "needs_interaction",
        reason: "aborted",
        actionsTaken,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (!navRace.settled) {
      return {
        status: "needs_interaction",
        reason: "navigation_failed",
        actionsTaken,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const deadline = startedAt + input.silentTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return {
          status: "needs_interaction",
          reason: "aborted",
          actionsTaken,
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (page.isClosed()) {
        return {
          status: "needs_interaction",
          reason: "aborted",
          actionsTaken,
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.captureCookies) {
        let onInitialOrigin = false;
        try {
          onInitialOrigin =
            new URL(page.url()).origin.toLowerCase() === initialOrigin.toLowerCase();
        } catch {
          onInitialOrigin = false;
        }
        if (onInitialOrigin) {
          const remainingForCookies = Math.max(1, deadline - Date.now());
          const cookieRace = await raceWithAbortAndTimeout(
            context.cookies([initialOrigin]),
            Math.min(EVALUATE_TIMEOUT_MS, remainingForCookies),
            signal,
            [],
          );
          if (signal?.aborted) {
            return {
              status: "needs_interaction",
              reason: "aborted",
              actionsTaken,
              elapsedMs: Date.now() - startedAt,
            };
          }
          if (cookieRace.settled && cookieRace.value.length > 0) {
            const selected = selectAuthOriginCookies(
              cookieRace.value,
              initialOrigin,
              input.captureCookies.names,
              Date.now(),
            );
            const fresh: Record<string, string> = {};
            let allMatched = true;
            for (const name of input.captureCookies.names) {
              const value = selected[name];
              if (!value || input.captureCookies.ignoreValues.has(value)) {
                allMatched = false;
                break;
              }
              fresh[name] = value;
            }
            if (allMatched && Object.keys(fresh).length === input.captureCookies.names.size) {
              return {
                status: "completed",
                reason: "cookies_captured",
                cookies: fresh,
                actionsTaken,
                elapsedMs: Date.now() - startedAt,
              };
            }
          }
        }
      }

      const now = Date.now();
      const remainingMs = Math.max(1, deadline - now);
      const canClick = (action: string) =>
        now - (lastClickedAt.get(action) ?? 0) >= CLICK_DEBOUNCE_MS;
      const evalParams = {
        autoClick: input.autoClick,
        expectedHost: input.expectedHost,
        allowAzureAccountClick: canClick("clicked:azure-account"),
        allowAzureKmsiClick: canClick("clicked:azure-kmsi"),
        allowCfIdpClick: canClick("clicked:azure-ad"),
        allowCfApproveClick: canClick("clicked:approve"),
        skipCompletionText: Boolean(input.captureCookies),
      };

      const evalRace = await raceWithAbortAndTimeout<PageInspectionResult>(
        page.evaluate(inspectAndActOnAuthPage, evalParams),
        Math.min(EVALUATE_TIMEOUT_MS, remainingMs),
        signal,
        { kind: "noop" },
      );
      if (signal?.aborted) {
        return {
          status: "needs_interaction",
          reason: "aborted",
          actionsTaken,
          elapsedMs: Date.now() - startedAt,
        };
      }

      const inspection = evalRace.value;
      if (inspection.kind === "completed") {
        return {
          status: "completed",
          reason: inspection.reason ?? "access_approved",
          actionsTaken,
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (inspection.kind === "needs_interaction") {
        return {
          status: "needs_interaction",
          reason: inspection.reason ?? "timeout",
          actionsTaken,
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (inspection.kind === "clicked" && inspection.action) {
        lastClickedAt.set(inspection.action, now);
        actionsTaken.push(inspection.action);
      }

      await sleepAbortable(pollIntervalMs, signal);
    }

    return {
      status: "needs_interaction",
      reason: "timeout",
      actionsTaken,
      elapsedMs: Date.now() - startedAt,
    };
  } catch {
    return {
      status: "needs_interaction",
      reason: signal?.aborted ? "aborted" : "navigation_failed",
      actionsTaken,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    await page?.close().catch(Function.constVoid);
    await contexts.persistSessionCookies?.(input.profileId).catch(Function.constVoid);
  }
}
