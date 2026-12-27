import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  clearPluginAuthSession,
  getPluginAuthSessionSettings,
  isPluginHttpError,
  setPluginAuthSessionPersistence,
} from "./pluginClient";
import type { PluginAuthSessionSettings } from "./pluginTypes";

function formatSavedTime(savedAt: number | null): string | null {
  if (savedAt === null || !Number.isFinite(savedAt)) return null;
  try {
    return new Date(savedAt).toLocaleString();
  } catch {
    return null;
  }
}

function isAuthBrowserUnavailable(error: unknown): boolean {
  return (
    isPluginHttpError(error) && (error.status === 501 || error.code === "auth_browser_unavailable")
  );
}

export function PluginAuthSessionSection() {
  const gt = useGT();
  const [settings, setSettings] = useState<PluginAuthSessionSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads host plugin auth session settings from the server on mount.
  useEffect(() => {
    let cancelled = false;
    void getPluginAuthSessionSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setUnavailable(false);
        setErrorMessage(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (isAuthBrowserUnavailable(error)) {
          setUnavailable(true);
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRetry = async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const next = await getPluginAuthSessionSettings();
      setSettings(next);
      setUnavailable(false);
    } catch (error) {
      if (isAuthBrowserUnavailable(error)) {
        setUnavailable(true);
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  };

  const handleToggle = async (checked: boolean) => {
    setSavingToggle(true);
    setErrorMessage(null);
    try {
      const next = await setPluginAuthSessionPersistence(checked);
      setSettings(next);
      toastManager.add({
        type: "success",
        title: checked
          ? gt`Plugin auth session persistence enabled`
          : gt`Plugin auth session persistence disabled`,
        description: checked
          ? gt`Encrypted session cookies will be restored after restarts.`
          : gt`Saved encrypted session snapshots were removed.`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorMessage(message);
      toastManager.add({
        type: "error",
        title: gt`Failed to update session persistence`,
        description: message,
      });
    } finally {
      setSavingToggle(false);
    }
  };

  const handleClear = async () => {
    setClearing(true);
    setErrorMessage(null);
    try {
      const next = await clearPluginAuthSession();
      setSettings(next);
      toastManager.add({
        type: "success",
        title: gt`Plugin auth session cleared`,
        description: gt`Cleared the shared plugin auth browser profile and saved session cookies.`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorMessage(message);
      toastManager.add({
        type: "error",
        title: gt`Failed to clear plugin auth session`,
        description: message,
      });
    } finally {
      setClearing(false);
    }
  };

  if (unavailable) {
    return null;
  }

  const isLockedByEnv =
    settings?.policy === "disabled_by_env" || settings?.policy === "enabled_by_env";
  const savedAtLabel = formatSavedTime(settings?.savedAt ?? null);
  const controlsDisabled = loading || savingToggle || clearing || settings === null;

  return (
    <SettingsSection
      id="plugins-auth-session"
      title={gt`Shared plugin auth browser`}
      headerAction={
        settings ? (
          <Badge variant={settings.hasPersistedSession ? "secondary" : "outline"} size="sm">
            <KeyRoundIcon className="size-3" aria-hidden />
            <span>{settings.hasPersistedSession ? gt`Session saved` : gt`No saved session`}</span>
          </Badge>
        ) : !loading && errorMessage ? (
          <Button size="xs" variant="outline" onClick={() => void handleRetry()}>
            <RefreshCwIcon className="size-3" aria-hidden />
            <span>{gt`Retry`}</span>
          </Button>
        ) : null
      }
    >
      <SettingsRow
        id="plugins-auth-session-persist"
        title={gt`Keep sign-in session across restarts`}
        description={
          <T>
            Encrypt and save session cookies (such as Azure SSO) from the shared plugin auth browser
            so you do not need to re-enter your password after reinstalling or restarting. Disabled
            by default.
          </T>
        }
        status={
          errorMessage ? (
            <span className="text-destructive">{errorMessage}</span>
          ) : settings?.policy === "disabled_by_env" ? (
            <span>
              <T>
                Disabled by deployment policy (
                <code className="font-mono">CT_PLUGIN_AUTH_PERSIST_SESSION=0</code>).
              </T>
            </span>
          ) : settings?.policy === "enabled_by_env" ? (
            <span>
              <T>
                Forced on by deployment policy (
                <code className="font-mono">CT_PLUGIN_AUTH_PERSIST_SESSION=1</code>).
              </T>
              {savedAtLabel ? (
                <>
                  {" "}
                  <T>
                    Encrypted snapshot last saved at <Var>{savedAtLabel}</Var>.
                  </T>
                </>
              ) : null}
            </span>
          ) : settings?.enabled && savedAtLabel ? (
            <span>
              <T>
                Encrypted snapshot last saved at <Var>{savedAtLabel}</Var>.
              </T>
            </span>
          ) : settings?.enabled ? (
            <span>
              <T>Enabled. Your next sign-in will be encrypted and stored for future restarts.</T>
            </span>
          ) : (
            <span>
              <T>
                Session cookies stay in memory only and are cleared when the app or container
                restarts.
              </T>
            </span>
          )
        }
      >
        <div className="flex items-center justify-end gap-2">
          {loading ? <Spinner className="size-3.5" /> : null}
          <Switch
            checked={Boolean(settings?.enabled)}
            disabled={controlsDisabled || isLockedByEnv}
            data-plugin-auth-persist-toggle="true"
            onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
            aria-label={gt`Keep sign-in session across restarts`}
          />
        </div>
      </SettingsRow>

      <SettingsRow
        id="plugins-auth-session-clear"
        title={gt`Clear shared auth session`}
        description={
          <T>
            Sign out and remove all cookies and saved encrypted snapshots from the shared plugin
            auth browser.
          </T>
        }
      >
        <div className="flex items-center justify-end">
          <Button
            size="sm"
            variant="outline"
            disabled={controlsDisabled}
            data-plugin-auth-clear-button="true"
            onClick={() => void handleClear()}
          >
            {clearing ? (
              <Spinner className="size-3.5" />
            ) : (
              <Trash2Icon className="size-3.5" aria-hidden />
            )}
            <span>{clearing ? gt`Clearing...` : gt`Clear session`}</span>
          </Button>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
