import { bundlesByTag, createSpaI18n } from '@rexezuge/web/i18n';
import { resolveLanguageTag } from '@rexezuge/web';
import en from './locales/en/translation.json';

/**
 * The languages the selector offers: the kit's twelve supported tags. A listed language must ship a catalog under
 * `locales/<tag>/translation.json`; `pnpm run validate:locales` checks the directories against this list.
 */
export const SUPPORTED_LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'nl', 'pt', 'pl', 'ja', 'zh-CN', 'zh-TW', 'ko'] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const LANGUAGE_STORAGE_KEY = 'durable-dav-router-lng';

/**
 * The SPA's i18n instance: the kit's (`@rexezuge/web/i18n`'s `createSpaI18n`).
 *
 * English ships eagerly (it is the fallback); every other language is its own Vite chunk, loaded on first use. The static
 * glob (rather than a variable dynamic import) is what lets Vite emit one chunk per locale without an
 * INEFFECTIVE_DYNAMIC_IMPORT warning or a 404 under Workers Assets serving. Tag resolution (`en_us`, `zh-Hant-TW` to
 * `zh-TW`) is the kit's `resolveLanguageTag`.
 */
export const spaI18n = createSpaI18n({
  supported: SUPPORTED_LANGUAGES,
  fallback: 'en',
  resources: { en },
  // English is the eager fallback above, so it is excluded from the lazy set (a dynamic import of a module that is also
  // imported statically cannot become its own chunk).
  loaders: bundlesByTag(
    import.meta.glob<{ default: Record<string, unknown> }>(['./locales/*/translation.json', '!./locales/en/translation.json']),
  ),
  storageKey: LANGUAGE_STORAGE_KEY,
});

/**
Resolve any tag to one the SPA ships (a region or script variant maps to its bundle, anything else to `en`).
*/
export function normalizeLanguage(tag: string | null | undefined): SupportedLanguage {
  return resolveLanguageTag(tag, SUPPORTED_LANGUAGES, 'en') as SupportedLanguage;
}
