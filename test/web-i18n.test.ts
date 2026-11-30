import { describe, expect, it } from 'vitest';
import { resolveLanguageTag } from '@rexezuge/web';
import { SUPPORTED_LOCALES } from '@rexezuge/shared';

/**
 * Language resolution is the kit's (`resolveLanguageTag`, used by `createSpaI18n` and `useSpaLanguage`); these pin the
 * behaviour this SPA depends on for its twelve shipped bundles. The precedence between sources (stored choice, then the
 * browser) is the kit hook's and is covered there.
 */
const resolve = (tag: string | null | undefined): string => resolveLanguageTag(tag, SUPPORTED_LOCALES, 'en');

describe('resolveLanguageTag over the shipped bundles', () => {
  it('maps a supported tag to itself', () => {
    for (const tag of SUPPORTED_LOCALES) expect(resolve(tag)).toBe(tag);
  });

  it('normalizes regional and underscore variants', () => {
    expect(resolve('fr-CA')).toBe('fr');
    expect(resolve('zh_TW')).toBe('zh-TW');
    expect(resolve('pt-BR')).toBe('pt');
    expect(resolve('EN_us')).toBe('en');
  });

  it('resolves Traditional Chinese variants to zh-TW rather than zh-CN', () => {
    expect(resolve('zh-HK')).toBe('zh-TW');
    expect(resolve('zh-Hant-TW')).toBe('zh-TW');
  });

  it('falls back to English for an absent, empty or unsupported tag', () => {
    for (const tag of [undefined, null, '', 'xx']) expect(resolve(tag)).toBe('en');
  });
});
