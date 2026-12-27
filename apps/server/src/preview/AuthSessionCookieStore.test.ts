// oxlint-disable effecttsgo/node-builtin-import -- Exercises filesystem encryption and permissions directly in tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  AuthSessionCookieStore,
  AuthSessionPersistencePolicyError,
  DEFAULT_PLUGIN_AUTH_PROFILE_ID,
  PLUGIN_AUTH_PERSIST_SESSION_ENV,
  extractSessionCookies,
  isPluginAuthProfileId,
  resolveAuthSessionPersistencePolicy,
  type CarriedSessionCookie,
} from "./AuthSessionCookieStore.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "auth-session-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

const sampleCookies: ReadonlyArray<CarriedSessionCookie> = [
  {
    name: "ESTSAUTH",
    value: "session-token-v1",
    domain: ".login.microsoftonline.com",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "None",
    partitionKey: "https://login.microsoftonline.com",
    _crHasCrossSiteAncestor: true,
  },
  {
    name: "ESTSAUTHLIGHT",
    value: "light-v1",
    domain: ".login.microsoftonline.com",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  },
];

describe("AuthSessionCookieStore", () => {
  it("defaults to disabled and refuses to persist until explicitly enabled", async () => {
    const baseDir = await makeTempDir();
    const store = new AuthSessionCookieStore({ baseDir, env: {} });

    const initial = await store.getSettings();
    expect(initial).toEqual({
      enabled: false,
      userEnabled: false,
      policy: "user_controlled",
      hasPersistedSession: false,
      savedAt: null,
    });

    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);
    expect(await store.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual([]);
  });

  it("encrypts session cookies on disk with 0600 permissions and restores across store instances", async () => {
    const baseDir = await makeTempDir();
    const key = NodeCrypto.randomBytes(32);
    const store1 = new AuthSessionCookieStore({
      baseDir,
      env: {},
      getOrCreateKey: async () => key,
    });

    await store1.setUserEnabled(true);
    await store1.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);

    const encPath = NodePath.join(
      baseDir,
      "auth-session-cookies",
      `${DEFAULT_PLUGIN_AUTH_PROFILE_ID}.enc`,
    );
    const rawDisk = await NodeFSP.readFile(encPath);
    expect(rawDisk.toString("utf8")).not.toContain("session-token-v1");
    expect(rawDisk.toString("utf8")).not.toContain("ESTSAUTH");
    if (NodePath.sep === "/") {
      const stat = await NodeFSP.stat(encPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const store2 = new AuthSessionCookieStore({
      baseDir,
      env: {},
      getOrCreateKey: async () => key,
    });
    const settings = await store2.getSettings();
    expect(settings.enabled).toBe(true);
    expect(settings.hasPersistedSession).toBe(true);
    expect(settings.savedAt).not.toBeNull();

    const loaded = await store2.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID);
    expect(loaded).toEqual(sampleCookies);
  });

  it("deletes disk snapshots immediately when empty cookie set is saved (sign-out) or toggle is disabled", async () => {
    const baseDir = await makeTempDir();
    const store = new AuthSessionCookieStore({ baseDir, env: {} });
    await store.setUserEnabled(true);
    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);
    expect((await store.getSettings()).hasPersistedSession).toBe(true);

    // Sign-out: empty session cookie list removes snapshot file.
    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, []);
    expect((await store.getSettings()).hasPersistedSession).toBe(false);
    expect(await store.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual([]);

    // Re-save, then turn toggle off -> immediately purges snapshots.
    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);
    expect((await store.getSettings()).hasPersistedSession).toBe(true);
    const afterOff = await store.setUserEnabled(false);
    expect(afterOff.enabled).toBe(false);
    expect(afterOff.hasPersistedSession).toBe(false);
    await expect(NodeFSP.access(NodePath.join(baseDir, "auth-session-cookies"))).rejects.toThrow();
  });

  it("enforces CT_PLUGIN_AUTH_PERSIST_SESSION=0 policy on startup and purges stale snapshots", async () => {
    const baseDir = await makeTempDir();
    const writer = new AuthSessionCookieStore({ baseDir, env: {} });
    await writer.setUserEnabled(true);
    await writer.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);

    const locked = new AuthSessionCookieStore({
      baseDir,
      env: { [PLUGIN_AUTH_PERSIST_SESSION_ENV]: "0" },
    });
    await locked.enforcePolicyOnStartup();
    await expect(NodeFSP.access(NodePath.join(baseDir, "auth-session-cookies"))).rejects.toThrow();

    const settings = await locked.getSettings();
    expect(settings.policy).toBe("disabled_by_env");
    expect(settings.enabled).toBe(false);
    expect(settings.hasPersistedSession).toBe(false);
    expect(await locked.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual([]);
    await expect(locked.setUserEnabled(true)).rejects.toBeInstanceOf(
      AuthSessionPersistencePolicyError,
    );
  });

  it("preserves disk snapshot on transient key retrieval error and cleans up only on corrupted ciphertext", async () => {
    const baseDir = await makeTempDir();
    const key1 = NodeCrypto.randomBytes(32);
    const key2 = NodeCrypto.randomBytes(32);
    const store1 = new AuthSessionCookieStore({
      baseDir,
      env: {},
      getOrCreateKey: async () => key1,
    });
    await store1.setUserEnabled(true);
    await store1.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies);

    // Transient key fetch failure must NOT delete the valid ciphertext on disk.
    let shouldFailKey = true;
    const storeTransientKeyError = new AuthSessionCookieStore({
      baseDir,
      env: {},
      getOrCreateKey: async () => {
        if (shouldFailKey) {
          throw new Error("temporary secret store error");
        }
        return key1;
      },
    });
    expect(await storeTransientKeyError.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual([]);
    expect((await storeTransientKeyError.getSettings()).hasPersistedSession).toBe(true);
    shouldFailKey = false;
    expect(await storeTransientKeyError.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual(
      sampleCookies,
    );

    // Mismatched key / corrupted ciphertext removes the unreadable snapshot.
    const storeWrongKey = new AuthSessionCookieStore({
      baseDir,
      env: {},
      getOrCreateKey: async () => key2,
    });
    expect(await storeWrongKey.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID)).toEqual([]);
    expect((await storeWrongKey.getSettings()).hasPersistedSession).toBe(false);
  });

  it("rejects stale captured generation writes after clearProfile and avoids concurrent init overwrite", async () => {
    const baseDir = await makeTempDir();
    const store = new AuthSessionCookieStore({ baseDir, env: {} });

    // Concurrent getSettings() + setUserEnabled(true) on cold start must keep enabled=true.
    const [, afterEnable] = await Promise.all([store.getSettings(), store.setUserEnabled(true)]);
    expect(afterEnable.enabled).toBe(true);
    expect((await store.getSettings()).enabled).toBe(true);

    // Captured generation before clearProfile must not resurrect cookies afterwards.
    const staleGen = store.captureGeneration(DEFAULT_PLUGIN_AUTH_PROFILE_ID);
    await store.clearProfile(DEFAULT_PLUGIN_AUTH_PROFILE_ID);
    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, sampleCookies, staleGen);
    expect((await store.getSettings()).hasPersistedSession).toBe(false);
  });

  it("ignores non-plugin-auth profiles, rejects non-session cookies, and preserves omitted sameSite", async () => {
    const baseDir = await makeTempDir();
    const store = new AuthSessionCookieStore({ baseDir, env: {} });
    await store.setUserEnabled(true);
    await store.save("default", sampleCookies);
    expect(await store.load("default")).toEqual([]);
    expect(isPluginAuthProfileId("ct-plugin-auth")).toBe(true);
    expect(isPluginAuthProfileId("ct-plugin-auth-qa")).toBe(true);
    expect(isPluginAuthProfileId("default")).toBe(false);
    expect(isPluginAuthProfileId("ct-plugin-auth/../etc")).toBe(false);

    // Omitted sameSite must stay omitted rather than coerced to Lax.
    await store.save(DEFAULT_PLUGIN_AUTH_PROFILE_ID, [
      {
        name: "NO_SAMESITE",
        value: "v1",
        domain: ".example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
    ]);
    const restored = await store.load(DEFAULT_PLUGIN_AUTH_PROFILE_ID);
    expect(restored).toEqual([
      {
        name: "NO_SAMESITE",
        value: "v1",
        domain: ".example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
    ]);
    expect("sameSite" in restored[0]!).toBe(false);

    expect(
      extractSessionCookies([
        { ...sampleCookies[0]!, expires: 1_800_000_000 },
        sampleCookies[1]!,
      ] as never),
    ).toEqual([sampleCookies[1]!]);
    expect(resolveAuthSessionPersistencePolicy({ [PLUGIN_AUTH_PERSIST_SESSION_ENV]: "1" })).toBe(
      "enabled_by_env",
    );
  });
});
