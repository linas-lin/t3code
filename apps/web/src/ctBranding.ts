export const CT_APP_BASE_NAME = "CT Code";
export const CT_APP_STAGE_LABEL = "CT";

export type WebAppBrand = "ct";

export interface ResolvedWebAppBranding {
  readonly baseName: string;
  readonly stageLabel: string;
  readonly displayName: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function normalizeWebAppBrand(value: string | null | undefined): WebAppBrand | null {
  const normalized = value?.trim().toLowerCase();
  return normalized === "ct" ? "ct" : null;
}

export function resolveConfiguredWebAppBrand(env: {
  readonly VITE_APP_BRAND?: string | undefined;
  readonly T3CODE_DESKTOP_VARIANT?: string | undefined;
}): WebAppBrand | null {
  const explicitBrand = env.VITE_APP_BRAND?.trim();
  if (explicitBrand) {
    return normalizeWebAppBrand(explicitBrand);
  }
  return normalizeWebAppBrand(env.T3CODE_DESKTOP_VARIANT);
}

export function resolveCtWebAppBranding(input: {
  readonly appBrand: string | null | undefined;
  readonly development: boolean;
}): ResolvedWebAppBranding | null {
  if (normalizeWebAppBrand(input.appBrand) !== "ct") {
    return null;
  }

  if (input.development) {
    return {
      baseName: CT_APP_BASE_NAME,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
      stageLabel: "Dev",
      displayName: `${CT_APP_BASE_NAME} (Dev)`,
    };
  }

  return {
    baseName: CT_APP_BASE_NAME,
    stageLabel: CT_APP_STAGE_LABEL,
    displayName: CT_APP_BASE_NAME,
  };
}

export function applyCtBrandingToIndexHtml(html: string, branding: ResolvedWebAppBranding): string {
  // Upstream bootstrapTitlePlugin overwrites <title> on every HTML entry; restore the EPUB preview title.
  if (html.includes('id="t3-epub-preview"')) {
    return html.replace(/<title>[^<]*<\/title>/, () => "<title>EPUB preview</title>");
  }

  // Only rewrite splash attributes on the main application entry document.
  if (!html.includes('id="boot-shell-card"')) {
    return html;
  }

  const escapedDisplayName = escapeHtml(branding.displayName);

  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapedDisplayName}</title>`)
    .replace(
      'aria-label="T3 Code splash screen"',
      () => `aria-label="${escapedDisplayName} splash screen"`,
    )
    .replace('alt="T3 Code"', () => `alt="${escapedDisplayName}"`)
    .replace("T3 Code opens when it's done.", () => `${escapedDisplayName} opens when it's done.`);
}

export function applyCtBrandingToWebManifest(
  rawManifestJson: string,
  branding: ResolvedWebAppBranding,
): string {
  const parsed: unknown = JSON.parse(rawManifestJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected web manifest JSON root to be a plain object.");
  }

  return `${JSON.stringify(
    {
      ...parsed,
      name: branding.baseName,
      short_name: branding.baseName,
    },
    null,
    2,
  )}\n`;
}
