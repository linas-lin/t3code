import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { FILL_PREVIEW_VIEWPORT } from "@t3tools/contracts/preview";
import * as Cause from "effect/Cause";
import { useGT } from "gt-react";
import { ExternalLinkIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useRef, useState } from "react";

import { ServerBrowserSurface, type ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { usePluginStore } from "./pluginStore";

const DEFAULT_AUTH_PROFILE_ID = "ct-plugin-auth";

export const PluginAuthBrowserModal = memo(function PluginAuthBrowserModal() {
  const gt = useGT();
  const session = usePluginStore((state) => state.authBrowserSession);
  const closeAuthBrowser = usePluginStore((state) => state.closeAuthBrowser);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const openPreview = useAtomCommand(previewEnvironment.open);
  const closePreview = useAtomCommand(previewEnvironment.close);

  const [tabStack, setTabStack] = useState<ReadonlyArray<string>>([]);
  const [openError, setOpenError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const surfaceRef = useRef<ServerBrowserHandle | null>(null);

  const threadId = session ? ThreadId.make(`ct-plugin-auth:${session.id}`) : null;
  const activeTabId = tabStack.length > 0 ? tabStack[tabStack.length - 1]! : null;

  const handleClose = () => {
    if (session) {
      closeAuthBrowser({ sessionId: session.id, pluginId: session.pluginId });
    } else {
      closeAuthBrowser();
    }
  };
  const closeOnEscape = useEffectEvent(handleClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and tears down the dedicated server-owned Chromium auth tab while this modal session is mounted
  useEffect(() => {
    if (!session || !primaryEnvironmentId || !threadId) {
      setTabStack([]);
      setOpenError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let openedAny = false;
    setTabStack([]);
    setOpenError(null);
    setLoading(true);

    void openPreview({
      environmentId: primaryEnvironmentId,
      input: {
        threadId,
        url: session.url,
        viewport: FILL_PREVIEW_VIEWPORT,
        profileId: session.profileId ?? DEFAULT_AUTH_PROFILE_ID,
        ...(session.proxyServer ? { proxyServer: session.proxyServer } : {}),
        runtime: "server",
      },
    })
      .then((result) => {
        if (cancelled) {
          if (result._tag === "Success") {
            void closePreview({
              environmentId: primaryEnvironmentId,
              input: { threadId },
            }).catch(() => undefined);
          }
          return;
        }
        if (result._tag === "Failure") {
          setOpenError(thrownErrorMessage(Cause.squash(result.cause)));
          setLoading(false);
          return;
        }
        openedAny = true;
        setTabStack([result.value.tabId]);
        setLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setOpenError(thrownErrorMessage(error));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      if (openedAny) {
        void closePreview({
          environmentId: primaryEnvironmentId,
          input: { threadId },
        }).catch(() => undefined);
      }
    };
  }, [closePreview, openPreview, primaryEnvironmentId, session, threadId]);

  const hasSession = session !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds the global Escape keydown listener while the auth browser dialog is open
  useEffect(() => {
    if (!hasSession) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeOnEscape();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasSession]);

  if (!session || !primaryEnvironmentId || !threadId) {
    return null;
  }

  const defaultTitle = gt`Built-in browser sign-in`;
  const defaultSubtitle = gt`Complete authentication in this window; it will close automatically once authorized.`;
  const proxyLabel = session.proxyServer ? gt` · Proxy: ${{ proxy: session.proxyServer }}` : "";

  return (
    <div
      data-slot="plugin-auth-browser-modal"
      data-plugin-id={session.pluginId}
      role="dialog"
      aria-modal
      aria-label={session.title ?? defaultTitle}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      className="fixed inset-0 z-[60] flex h-dvh w-screen items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div className="relative flex h-[min(86vh,860px)] w-[min(92vw,1080px)] min-h-0 flex-col overflow-hidden rounded-2xl border border-border/80 bg-background shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-muted/30 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-foreground">
              {session.title ?? defaultTitle}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {session.subtitle ?? defaultSubtitle}
              {proxyLabel}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {activeTabId ? (
              <button
                type="button"
                aria-label={gt`Reload page`}
                onClick={() => surfaceRef.current?.reload()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <RefreshCwIcon className="size-3.5" aria-hidden />
                <span>{gt`Reload`}</span>
              </button>
            ) : null}
            <a
              href={session.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <span>{gt`Open in external browser`}</span>
              <ExternalLinkIcon className="size-3.5" aria-hidden />
            </a>
            <button
              type="button"
              aria-label={gt`Close sign-in window`}
              onClick={handleClose}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/70 bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-4" aria-hidden />
            </button>
          </div>
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col bg-background">
          {openError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="max-w-lg text-sm font-medium text-destructive">
                {gt`Failed to start built-in browser: ${{ error: openError }}`}
              </div>
              <a
                href={session.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted/80"
              >
                {gt`Open in external browser instead`}
                <ExternalLinkIcon className="size-3.5" aria-hidden />
              </a>
            </div>
          ) : loading || !activeTabId ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              {gt`Starting built-in browser, please wait…`}
            </div>
          ) : (
            <ServerBrowserSurface
              key={`${threadId}:${activeTabId}`}
              ref={surfaceRef}
              environmentId={primaryEnvironmentId}
              threadId={threadId}
              tabId={activeTabId}
              visible
              followSize
              onPopup={(popupTabId) => {
                setTabStack((prev) => (prev.includes(popupTabId) ? prev : [...prev, popupTabId]));
              }}
              onGone={() => {
                setTabStack((prev) =>
                  prev.length > 1 && prev[prev.length - 1] === activeTabId
                    ? prev.slice(0, -1)
                    : prev,
                );
              }}
              className="h-full w-full flex-1"
            />
          )}
        </div>
      </div>
    </div>
  );
});
