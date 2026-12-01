import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
// The key extractor lives in `scripts/i18n-coverage.ts`, so the key coverage asserted here and the code-to-bundle check
// `pnpm run validate:locales` runs (`rexezuge locales validate --call-sites`) read the same call shapes.
import { computedKeySites, referencedKeys } from '../scripts/i18n-coverage.js';
// The SPA's supported list is the kit's shared table (`@rexezuge/shared`).
import { SUPPORTED_LOCALES as WEB_LOCALES } from '@rexezuge/shared';

// NOTE: `apps/web/src/i18n.ts` is not importable in this node unit-test env: it pulls `i18next`/`react-i18next` (web-only
// deps, not resolvable from the repo root) and a Vite `import.meta.glob` locale chunk map. Language resolution is the
// kit's (`createSpaI18n`, `resolveLanguageTag`), covered by `test/web-i18n.test.ts`; the bundles themselves are covered by
// `pnpm run validate:locales` (key parity of all bundles + bundle-dir parity with the kit's `SUPPORTED_LOCALES`) and by the
// `web locale key coverage` suite below.

/**
Every leaf in a bundle as a dotted key. Shared by the key-coverage and
bundle-parity suites so they cannot disagree about what a key is.
*/
function flatten(node: Record<string, unknown>, prefix = '', out: [string, unknown][] = []): [string, unknown][] {
  const entries = Object.entries(node);
  for (const [key, value] of entries) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) flatten(value as Record<string, unknown>, dotted, out);
    else out.push([dotted, value]);
  }
  return out;
}

/**
Web locale key coverage, in both directions.

`validate_locales.mjs` compared every bundle against `en`, which answers "are
the translations consistent?" and never "do the keys exist?" — so a `t('…')`
naming a key absent from `en` passed every check and silently rendered
i18next's own fallback. Every such call site passes an English default as its
second argument, which is precisely why it is invisible: the UI looks correct,
in English, forever, and the only evidence is that a translator opens the
bundle and finds nothing there.

A key in the bundle with no caller is the mirror problem — a translation that
looks maintained but is unreachable, so a fix to it can never ship.
*/
describe('web locale key coverage', () => {
  const WEB_SRC = path.join(import.meta.dirname, '..', 'apps', 'web', 'src');

  const enBundle = JSON.parse(readFileSync(path.join(WEB_SRC, 'locales', 'en', 'translation.json'), 'utf8')) as Record<string, unknown>;
  const referenced = referencedKeys(WEB_SRC);
  const bundleKeys = new Set(flatten(enBundle).map(([key]) => key));

  it('resolves every key the SPA asks for', () => {
    // A missing key renders i18next's raw key path in production, not the English
    // default: the second argument to `t()` is a *default value*, honoured only
    // when `returnEmptyString` and the key are both absent from the resource —
    // which is a runtime detail no type system checks and no status-code test
    // sees. Assert the resource exists.
    const unresolved = [...referenced].filter(([key]) => !bundleKeys.has(key)).map(([key, where]) => `${key} (${where})`);
    expect(unresolved).toEqual([]);
  });

  it('has no unreachable keys in the bundle', () => {
    const orphans = [...bundleKeys].filter((key) => !referenced.has(key)).sort();
    expect(orphans).toEqual([]);
  });

  it('has no computed t() keys, which no static check can see', () => {
    // `t(\`${ns}.${x}\`)` would make every key in the bundle unreferenceable by
    // this check and every missing key undetectable, silently. There is none; a
    // new one has to be reported rather than quietly disable the coverage.
    expect(computedKeySites(WEB_SRC)).toEqual([]);
  });

  it('ships the same keys in every locale directory', () => {
    const localesDir = path.join(WEB_SRC, 'locales');
    const tags = readdirSync(localesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(tags).toContain('en');
    for (const tag of tags) {
      const other = JSON.parse(readFileSync(path.join(localesDir, tag, 'translation.json'), 'utf8')) as Record<string, unknown>;
      expect({
        tag,
        keys: flatten(other)
          .map(([key]) => key)
          .sort(),
      }).toEqual({ tag, keys: [...bundleKeys].sort() });
    }
  });
});

/**
Every language the selector offers must carry a real catalog. The selector
takes its list from the kit, so a missing directory is not a silent English
fallback in production — `loadLanguage` throws and the language card reports
the failure. These assertions keep the 12 bundles honest in the unit suite
as well as in `validate:locales`.
*/
describe('web locale bundles', () => {
  const WEB_SRC = path.join(import.meta.dirname, '..', 'apps', 'web', 'src');
  const localesDir = path.join(WEB_SRC, 'locales');
  const tags = readdirSync(localesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const read = (tag: string): [string, unknown][] =>
    flatten(JSON.parse(readFileSync(path.join(localesDir, tag, 'translation.json'), 'utf8')) as Record<string, unknown>);
  const en = read('en');
  const placeholders = (value: unknown): string[] => {
    if (typeof value !== 'string') return [];
    const found = new Set<string>();
    let rest = value;
    for (;;) {
      const start = rest.indexOf('{{');
      if (start === -1) break;
      const end = rest.indexOf('}}', start + 2);
      if (end === -1) break;
      found.add(rest.slice(start, end + 2));
      rest = rest.slice(end + 2);
    }
    return [...found].sort();
  };

  it('offers exactly the kit-supported languages, each with a catalog', () => {
    expect([...WEB_LOCALES].sort()).toEqual(tags);
  });

  it('keeps keys, order, and placeholders identical to English', () => {
    for (const tag of tags) {
      if (tag === 'en') continue;
      const entries = read(tag);
      expect(
        entries.map(([key]) => key),
        tag,
      ).toEqual(en.map(([key]) => key));
      for (const [key, value] of entries) {
        const expected = en.find(([enKey]) => enKey === key)?.[1];
        expect(typeof value, `${tag}:${key}`).toBe('string');
        expect((value as string).length, `${tag}:${key}`).toBeGreaterThan(0);
        expect(placeholders(value), `${tag}:${key}`).toEqual(placeholders(expected));
      }
    }
  });

  it('actually translates rather than echoing English back', () => {
    const englishCancel = en.find(([key]) => key === 'common.cancel')?.[1];
    for (const tag of tags) {
      if (tag === 'en') continue;
      const cancel = read(tag).find(([key]) => key === 'common.cancel')?.[1];
      expect(cancel, tag).not.toBe(englishCancel);
    }
    // The two Chinese catalogs are distinct products of the same build step;
    // an accidental copy would leave every Traditional reader with Simplified text.
    const simplified = read('zh-CN');
    const traditional = read('zh-TW');
    expect(simplified.some(([, value], index) => value !== traditional[index]?.[1])).toBe(true);
  });
});
