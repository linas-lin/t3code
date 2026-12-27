// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Dedicated encrypted persistence helper for plugin auth session cookies.
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BrowserContext } from "playwright-core";

export const PLUGIN_AUTH_PERSIST_SESSION_ENV = "CT_PLUGIN_AUTH_PERSIST_SESSION";
export const DEFAULT_PLUGIN_AUTH_PROFILE_ID = "ct-plugin-auth";

const COOKIE_DIR_NAME = "auth-session-cookies";
const PREFERENCE_FILE_NAME = "auth-session-persistence.json";
const FALLBACK_KEY_FILE_NAME = ".auth-session-key.bin";
const ENVELOPE_MAGIC = Buffer.from("CTAS", "ascii");
const ENVELOPE_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const VALID_SAME_SITE = new Set(["Strict", "Lax", "None"]);
const SAFE_PROFILE_ID_RE = /^ct-plugin-auth(?:-[a-z0-9_-]{1,40})?$/;

export type PluginAuthSessionPersistencePolicy =
  | "user_controlled"
  | "disabled_by_env"
  | "enabled_by_env";

export interface PluginAuthSessionSettings {
  readonly enabled: boolean;
  readonly userEnabled: boolean;
  readonly policy: PluginAuthSessionPersistencePolicy;
  readonly hasPersistedSession: boolean;
  readonly savedAt: number | null;
}

export interface AuthSessionGeneration {
  readonly global: number;
  readonly profile: number;
}

export type PlaywrightAuthCookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number] & {
  readonly partitionKey?: string;
  readonly _crHasCrossSiteAncestor?: boolean;
};

export type CarriedSessionCookie = Parameters<BrowserContext["addCookies"]>[0][number] & {
  readonly partitionKey?: string;
  readonly _crHasCrossSiteAncestor?: boolean;
};

interface PersistedPreferencePayload {
  readonly version: 1;
  readonly persistSessionCookies: boolean;
}

interface PersistedCookiesPayload {
  readonly version: 1;
  readonly profileId: string;
  readonly savedAt: number;
  readonly cookies: ReadonlyArray<CarriedSessionCookie>;
}

export interface AuthSessionCookieStoreOptions {
  readonly baseDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly getOrCreateKey?: () => Promise<Uint8Array>;
  readonly now?: () => number;
}

export class AuthSessionPersistencePolicyError extends Schema.TaggedError<AuthSessionPersistencePolicyError>()(
  "AuthSessionPersistencePolicyError",
  {
    message: Schema.String,
  },
) {
  readonly code = "policy_locked" as const;
}

export const isAuthSessionPersistencePolicyError = Schema.is(AuthSessionPersistencePolicyError);

export class AuthSessionPersistenceError extends Schema.TaggedError<AuthSessionPersistenceError>()(
  "AuthSessionPersistenceError",
  {
    cause: Schema.Defect(),
  },
) {}

export function isPluginAuthProfileId(profileId: string): boolean {
  return SAFE_PROFILE_ID_RE.test(profileId);
}

export function resolveAuthSessionPersistencePolicy(
  env: NodeJS.ProcessEnv = process.env,
): PluginAuthSessionPersistencePolicy {
  const raw = env[PLUGIN_AUTH_PERSIST_SESSION_ENV]?.trim().toLowerCase();
  if (!raw) return "user_controlled";
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no" || raw === "disabled") {
    return "disabled_by_env";
  }
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes" || raw === "enabled") {
    return "enabled_by_env";
  }
  return "user_controlled";
}

export function extractSessionCookies(
  cookies: ReadonlyArray<PlaywrightAuthCookie>,
): CarriedSessionCookie[] {
  const result: CarriedSessionCookie[] = [];
  for (const cookie of cookies) {
    // Chromium CDP marks session cookies strictly with expires === -1. Persistent cookies (expires > 0)
    // are flushed to SQLite on close, and expires === 0 / non-numeric entries are expired or invalid.
    if (cookie.expires !== -1) continue;
    if (!cookie.name || !cookie.domain) continue;
    const sameSite =
      typeof cookie.sameSite === "string" && VALID_SAME_SITE.has(cookie.sameSite)
        ? (cookie.sameSite as "Strict" | "Lax" | "None")
        : undefined;
    result.push({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
      expires: -1,
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      ...(sameSite ? { sameSite } : {}),
      ...(typeof cookie.partitionKey === "string" && cookie.partitionKey.length > 0
        ? { partitionKey: cookie.partitionKey }
        : {}),
      ...(typeof cookie._crHasCrossSiteAncestor === "boolean"
        ? { _crHasCrossSiteAncestor: cookie._crHasCrossSiteAncestor }
        : {}),
    });
  }
  return result;
}

function sanitizeDecodedCookies(raw: unknown): CarriedSessionCookie[] {
  if (!Array.isArray(raw)) return [];
  const result: CarriedSessionCookie[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (
      typeof record.name !== "string" ||
      record.name.length === 0 ||
      typeof record.value !== "string" ||
      typeof record.domain !== "string" ||
      record.domain.length === 0 ||
      record.expires !== -1
    ) {
      continue;
    }
    const sameSite =
      typeof record.sameSite === "string" && VALID_SAME_SITE.has(record.sameSite)
        ? (record.sameSite as "Strict" | "Lax" | "None")
        : undefined;
    result.push({
      name: record.name,
      value: record.value,
      domain: record.domain,
      path: typeof record.path === "string" && record.path.length > 0 ? record.path : "/",
      expires: -1,
      httpOnly: Boolean(record.httpOnly),
      secure: Boolean(record.secure),
      ...(sameSite ? { sameSite } : {}),
      ...(typeof record.partitionKey === "string" && record.partitionKey.length > 0
        ? { partitionKey: record.partitionKey }
        : {}),
      ...(typeof record._crHasCrossSiteAncestor === "boolean"
        ? { _crHasCrossSiteAncestor: record._crHasCrossSiteAncestor }
        : {}),
    });
  }
  return result;
}

async function writeFileAtomic0600(filePath: string, data: Uint8Array | string): Promise<void> {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(tempPath, data, { mode: 0o600 });
    await NodeFSP.chmod(tempPath, 0o600);
    await NodeFSP.rename(tempPath, filePath);
    await NodeFSP.chmod(filePath, 0o600);
  } finally {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function encryptPayload(key: Uint8Array, profileId: string, plaintext: Buffer): Buffer {
  const iv = NodeCrypto.randomBytes(IV_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(profileId, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([ENVELOPE_MAGIC, Buffer.from([ENVELOPE_VERSION]), iv, authTag, ciphertext]);
}

function decryptPayload(key: Uint8Array, profileId: string, raw: Uint8Array): Buffer | null {
  const minBytes = ENVELOPE_MAGIC.length + 1 + IV_BYTES + AUTH_TAG_BYTES;
  if (raw.byteLength < minBytes) return null;
  const buf = Buffer.from(raw);
  if (!buf.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) return null;
  const version = buf[ENVELOPE_MAGIC.length];
  if (version !== ENVELOPE_VERSION) return null;
  const ivStart = ENVELOPE_MAGIC.length + 1;
  const tagStart = ivStart + IV_BYTES;
  const dataStart = tagStart + AUTH_TAG_BYTES;
  const iv = buf.subarray(ivStart, tagStart);
  const authTag = buf.subarray(tagStart, dataStart);
  const ciphertext = buf.subarray(dataStart);
  try {
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(profileId, "utf8"));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

export class AuthSessionCookieStore {
  private readonly baseDir: string;
  private readonly cookiesDir: string;
  private readonly preferencePath: string;
  private readonly fallbackKeyPath: string;
  private readonly policy: PluginAuthSessionPersistencePolicy;
  private readonly getOrCreateKeyOverride: (() => Promise<Uint8Array>) | undefined;
  private readonly now: () => number;

  private preferenceLoadPromise: Promise<void> | undefined;
  private userEnabled = false;
  private cachedKeyPromise: Promise<Uint8Array> | undefined;
  private globalGeneration = 0;
  private readonly profileGenerations = new Map<string, number>();
  private readonly profileQueues = new Map<string, Promise<void>>();
  private preferenceQueue: Promise<void> = Promise.resolve();

  constructor(options: AuthSessionCookieStoreOptions) {
    this.baseDir = options.baseDir;
    this.cookiesDir = NodePath.join(options.baseDir, COOKIE_DIR_NAME);
    this.preferencePath = NodePath.join(options.baseDir, PREFERENCE_FILE_NAME);
    this.fallbackKeyPath = NodePath.join(options.baseDir, FALLBACK_KEY_FILE_NAME);
    this.policy = resolveAuthSessionPersistencePolicy(options.env);
    this.getOrCreateKeyOverride = options.getOrCreateKey;
    this.now = options.now ?? (() => Date.now());
  }

  getPolicy(): PluginAuthSessionPersistencePolicy {
    return this.policy;
  }

  captureGeneration(profileId: string): AuthSessionGeneration {
    return {
      global: this.globalGeneration,
      profile: this.profileGenerations.get(profileId) ?? 0,
    };
  }

  private isGenerationCurrent(profileId: string, expected: AuthSessionGeneration): boolean {
    return (
      this.globalGeneration === expected.global &&
      (this.profileGenerations.get(profileId) ?? 0) === expected.profile
    );
  }

  private ensurePreferenceLoaded(): Promise<void> {
    if (!this.preferenceLoadPromise) {
      this.preferenceLoadPromise = (async () => {
        try {
          const text = await NodeFSP.readFile(this.preferencePath, "utf8");
          const parsed = JSON.parse(text) as Partial<PersistedPreferencePayload>;
          this.userEnabled = parsed?.version === 1 && parsed?.persistSessionCookies === true;
        } catch {
          this.userEnabled = false;
        }
        if (this.policy === "disabled_by_env") {
          await this.purgeDiskSnapshots().catch(() => undefined);
        }
      })();
    }
    return this.preferenceLoadPromise;
  }

  async enforcePolicyOnStartup(): Promise<void> {
    await this.ensurePreferenceLoaded();
  }

  async isEnabled(): Promise<boolean> {
    await this.ensurePreferenceLoaded();
    if (this.policy === "disabled_by_env") return false;
    if (this.policy === "enabled_by_env") return true;
    return this.userEnabled;
  }

  private cookieFilePath(profileId: string): string {
    return NodePath.join(this.cookiesDir, `${profileId}.enc`);
  }

  private async getOrCreateKey(): Promise<Uint8Array> {
    if (!this.cachedKeyPromise) {
      const pending = (async () => {
        if (this.getOrCreateKeyOverride) {
          const supplied = await this.getOrCreateKeyOverride();
          if (supplied.byteLength !== KEY_BYTES) {
            throw new AuthSessionPersistenceError({
              cause: `Expected ${KEY_BYTES}-byte encryption key.`,
            });
          }
          return Uint8Array.from(supplied);
        }
        await NodeFSP.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
        try {
          const existing = await NodeFSP.readFile(this.fallbackKeyPath);
          if (existing.byteLength === KEY_BYTES) {
            await NodeFSP.chmod(this.fallbackKeyPath, 0o600).catch(() => undefined);
            return Uint8Array.from(existing);
          }
        } catch {
          // Create a new key below.
        }
        const generated = NodeCrypto.randomBytes(KEY_BYTES);
        try {
          await NodeFSP.writeFile(this.fallbackKeyPath, generated, { flag: "wx", mode: 0o600 });
          await NodeFSP.chmod(this.fallbackKeyPath, 0o600).catch(() => undefined);
          return Uint8Array.from(generated);
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "EEXIST") {
            const raced = await NodeFSP.readFile(this.fallbackKeyPath);
            if (raced.byteLength === KEY_BYTES) {
              return Uint8Array.from(raced);
            }
          }
          // Existing file is corrupt or wrong length: replace atomically.
          await writeFileAtomic0600(this.fallbackKeyPath, generated);
          return Uint8Array.from(generated);
        }
      })();
      this.cachedKeyPromise = pending;
      void pending.catch(() => {
        if (this.cachedKeyPromise === pending) {
          this.cachedKeyPromise = undefined;
        }
      });
    }
    return this.cachedKeyPromise;
  }

  private enqueueProfileOp<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileQueues.get(profileId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.profileQueues.set(profileId, tail);
    void tail.finally(() => {
      if (this.profileQueues.get(profileId) === tail) {
        this.profileQueues.delete(profileId);
      }
    });
    return run;
  }

  private async waitForAllProfileOps(): Promise<void> {
    const pending = [...this.profileQueues.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  private async purgeDiskSnapshots(): Promise<void> {
    await NodeFSP.rm(this.cookiesDir, { recursive: true, force: true }).catch(() => undefined);
  }

  async load(profileId: string): Promise<ReadonlyArray<CarriedSessionCookie>> {
    if (!isPluginAuthProfileId(profileId)) return [];
    const expectedGen = this.captureGeneration(profileId);
    if (!(await this.isEnabled())) return [];
    if (!this.isGenerationCurrent(profileId, expectedGen)) return [];

    return this.enqueueProfileOp(profileId, async () => {
      if (!this.isGenerationCurrent(profileId, expectedGen)) return [];
      if (!(await this.isEnabled())) return [];
      const filePath = this.cookieFilePath(profileId);
      let raw: Buffer;
      try {
        raw = await NodeFSP.readFile(filePath);
      } catch {
        return [];
      }
      // Keep the encrypted file intact if key retrieval fails transiently (e.g. store I/O hiccup).
      let key: Uint8Array;
      try {
        key = await this.getOrCreateKey();
      } catch {
        return [];
      }
      const decrypted = decryptPayload(key, profileId, raw);
      if (!decrypted) {
        await NodeFSP.rm(filePath, { force: true }).catch(() => undefined);
        return [];
      }
      try {
        const parsed = JSON.parse(decrypted.toString("utf8")) as Partial<PersistedCookiesPayload>;
        if (parsed?.version !== 1 || parsed?.profileId !== profileId) {
          await NodeFSP.rm(filePath, { force: true }).catch(() => undefined);
          return [];
        }
        return sanitizeDecodedCookies(parsed.cookies);
      } catch {
        await NodeFSP.rm(filePath, { force: true }).catch(() => undefined);
        return [];
      }
    });
  }

  async save(
    profileId: string,
    cookies: ReadonlyArray<CarriedSessionCookie>,
    capturedGeneration?: AuthSessionGeneration,
  ): Promise<void> {
    if (!isPluginAuthProfileId(profileId)) return;
    const expectedGen = capturedGeneration ?? this.captureGeneration(profileId);
    if (!this.isGenerationCurrent(profileId, expectedGen)) return;
    if (!(await this.isEnabled())) return;
    if (!this.isGenerationCurrent(profileId, expectedGen)) return;
    const sanitized = sanitizeDecodedCookies(cookies);

    await this.enqueueProfileOp(profileId, async () => {
      if (!this.isGenerationCurrent(profileId, expectedGen)) return;
      if (!(await this.isEnabled())) return;
      const filePath = this.cookieFilePath(profileId);
      // Overwrite-only semantics: if the browser no longer holds any session cookies (e.g. after sign-out),
      // delete the snapshot on disk so an old session can never resurrect on restart.
      if (sanitized.length === 0) {
        await NodeFSP.rm(filePath, { force: true }).catch(() => undefined);
        return;
      }
      await NodeFSP.mkdir(this.cookiesDir, { recursive: true, mode: 0o700 });
      await NodeFSP.chmod(this.cookiesDir, 0o700).catch(() => undefined);
      const key = await this.getOrCreateKey();
      const payload: PersistedCookiesPayload = {
        version: 1,
        profileId,
        savedAt: this.now(),
        cookies: sanitized,
      };
      const encrypted = encryptPayload(
        key,
        profileId,
        Buffer.from(JSON.stringify(payload), "utf8"),
      );
      await writeFileAtomic0600(filePath, encrypted);
    });
  }

  async clearProfile(profileId: string): Promise<void> {
    if (!isPluginAuthProfileId(profileId)) return;
    this.profileGenerations.set(profileId, (this.profileGenerations.get(profileId) ?? 0) + 1);
    await this.enqueueProfileOp(profileId, async () => {
      await NodeFSP.rm(this.cookieFilePath(profileId), { force: true }).catch(() => undefined);
    });
  }

  async clearAll(): Promise<void> {
    this.globalGeneration += 1;
    await this.waitForAllProfileOps();
    await this.purgeDiskSnapshots();
  }

  async setUserEnabled(enabled: boolean): Promise<PluginAuthSessionSettings> {
    const run = this.preferenceQueue
      .catch(() => undefined)
      .then(async () => {
        await this.ensurePreferenceLoaded();
        if (this.policy === "disabled_by_env" && enabled) {
          throw new AuthSessionPersistencePolicyError({
            message: `Session persistence is disabled by environment variable ${PLUGIN_AUTH_PERSIST_SESSION_ENV}.`,
          });
        }
        if (this.policy === "enabled_by_env" && !enabled) {
          throw new AuthSessionPersistencePolicyError({
            message: `Session persistence is forced enabled by environment variable ${PLUGIN_AUTH_PERSIST_SESSION_ENV}.`,
          });
        }
        const payload: PersistedPreferencePayload = {
          version: 1,
          persistSessionCookies: enabled,
        };
        await writeFileAtomic0600(this.preferencePath, JSON.stringify(payload, null, 2));
        this.userEnabled = enabled;
        if (!enabled) {
          await this.clearAll();
        }
        return await this.getSettings();
      });
    this.preferenceQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async inspectPersistedMetadata(): Promise<{
    readonly hasPersistedSession: boolean;
    readonly savedAt: number | null;
  }> {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(this.cookiesDir);
    } catch {
      return { hasPersistedSession: false, savedAt: null };
    }
    let latestSavedAt: number | null = null;
    let hasAny = false;
    for (const entry of entries) {
      if (!entry.endsWith(".enc")) continue;
      const profileId = entry.slice(0, -4);
      if (!isPluginAuthProfileId(profileId)) continue;
      try {
        const stat = await NodeFSP.stat(NodePath.join(this.cookiesDir, entry));
        if (!stat.isFile() || stat.size === 0) continue;
        hasAny = true;
        const mtimeMs = Math.floor(stat.mtimeMs);
        if (latestSavedAt === null || mtimeMs > latestSavedAt) {
          latestSavedAt = mtimeMs;
        }
      } catch {
        continue;
      }
    }
    return { hasPersistedSession: hasAny, savedAt: latestSavedAt };
  }

  async getSettings(): Promise<PluginAuthSessionSettings> {
    await this.ensurePreferenceLoaded();
    const userEnabled = this.userEnabled;
    const enabled =
      this.policy === "disabled_by_env"
        ? false
        : this.policy === "enabled_by_env"
          ? true
          : userEnabled;
    const meta = enabled
      ? await this.inspectPersistedMetadata()
      : { hasPersistedSession: false, savedAt: null };
    return {
      enabled,
      userEnabled,
      policy: this.policy,
      hasPersistedSession: meta.hasPersistedSession,
      savedAt: meta.savedAt,
    };
  }
}
