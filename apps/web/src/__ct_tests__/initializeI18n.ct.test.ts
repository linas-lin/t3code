import { describe, expect, it, vi } from "vite-plus/test";

let capturedLoadTranslations: ((locale: string) => Promise<unknown>) | undefined;

vi.mock("gt-react", () => ({
  initializeGT: (options: { loadTranslations: (locale: string) => Promise<unknown> }) => {
    capturedLoadTranslations = options.loadTranslations;
  },
}));

describe("initializeI18n CT translation overlay", () => {
  it("returns an empty catalog for the default English locale", async () => {
    vi.resetModules();
    capturedLoadTranslations = undefined;
    const { initializeI18n } = await import("../i18n/initializeI18n");
    initializeI18n();
    expect(capturedLoadTranslations).toBeTypeOf("function");

    const catalog = await capturedLoadTranslations!("en");
    expect(catalog).toEqual({});
  });

  it("merges CT zh translations on top of upstream zh translations", async () => {
    vi.resetModules();
    capturedLoadTranslations = undefined;
    const { initializeI18n } = await import("../i18n/initializeI18n");
    initializeI18n();

    const catalog = (await capturedLoadTranslations!("zh")) as Record<string, unknown>;
    const upstreamZh = (await import("../i18n/translations/zh.json")).default as Record<
      string,
      unknown
    >;
    const ctZh = (await import("../i18n/ct-translations/zh.json")).default as Record<
      string,
      unknown
    >;

    const [upstreamKey] = Object.keys(upstreamZh);
    const [ctKey] = Object.keys(ctZh);
    expect(upstreamKey).toBeDefined();
    expect(ctKey).toBeDefined();
    expect(catalog[upstreamKey!]).toEqual(upstreamZh[upstreamKey!]);
    expect(catalog[ctKey!]).toEqual(ctZh[ctKey!]);
  });

  it("loads upstream translations cleanly for locales without a CT overlay", async () => {
    vi.resetModules();
    capturedLoadTranslations = undefined;
    const { initializeI18n } = await import("../i18n/initializeI18n");
    initializeI18n();

    const catalog = (await capturedLoadTranslations!("fr")) as Record<string, unknown>;
    const upstreamFr = (await import("../i18n/translations/fr.json")).default as Record<
      string,
      unknown
    >;
    const [upstreamKey] = Object.keys(upstreamFr);
    expect(upstreamKey).toBeDefined();
    expect(catalog[upstreamKey!]).toEqual(upstreamFr[upstreamKey!]);
  });
});
