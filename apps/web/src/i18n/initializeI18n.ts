import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

const ctTranslationLoaders = import.meta.glob<{ default: Record<string, unknown> }>(
  "./ct-translations/*.json",
);

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const basePromise: Promise<{ default: Record<string, unknown> }> = loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  const ctLoader = ctTranslationLoaders[`./ct-translations/${locale}.json`];
  const [baseModule, ctModule] = await Promise.all([
    basePromise,
    ctLoader ? loadOptionalChunk(ctLoader) : Promise.resolve(undefined),
  ]);
  if (!ctModule) return baseModule.default;
  return { ...baseModule.default, ...ctModule.default };
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
