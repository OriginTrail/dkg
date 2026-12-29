import { createHash } from 'node:crypto';

/**
 * For the tests of what has to come out alike on every node, whatever language
 * its system uses. Shared by the packages, so that they mean the same thing.
 */
interface Row { subject: string; predicate: string; object: string; graph: string }

/** Values that other languages sort in another order than American English: Danish has `aa` last, Croatian `čb` after `cz`. */
const VALUES = ['aa', 'b', 'B', '_', '1', 'A', 'z', 'é', 'cz', 'čb'];

/** Rows whose order depends on the language. */
export const languageDependentRows = (subject: string): Row[] =>
  VALUES.map((value) => ({ subject, predicate: 'http://schema.org/name', object: `"${value}"`, graph: '' }));

/** The digest of a share over its rows in the order of `language`, worked out without the code under test. */
export function digestInOrderOf(language: string, rows: readonly Omit<Row, 'graph'>[]): string {
  const { compare } = new Intl.Collator(language);
  const sorted = rows.map(({ subject, predicate, object }) => JSON.stringify([subject, predicate, object, ''])).sort(compare);
  return `sha256:${createHash('sha256').update(`[${sorted.join(',')}]`).digest('hex')}`;
}

/**
 * Let this process behave as if the system language was `language`: a
 * comparison and a collator that name no language take it. `unnamed` counts
 * the comparisons that named none. `end` has to be called in any case.
 */
export function useSystemLanguage(language: string): { unnamed: () => number; end: () => void } {
  const { Collator } = Intl;
  const { localeCompare } = String.prototype;
  let unnamed = 0;
  // eslint-disable-next-line no-extend-native
  String.prototype.localeCompare = function (this: string, other: string, named?: Intl.LocalesArgument, options?: Intl.CollatorOptions) {
    if (named === undefined) unnamed += 1;
    return localeCompare.call(this, other, (named ?? language) as string, options);
  };
  Intl.Collator = function (named?: Intl.LocalesArgument, options?: Intl.CollatorOptions) {
    return new Collator(named ?? language, options);
  } as unknown as typeof Intl.Collator;
  return {
    unnamed: () => unnamed,
    end: () => { String.prototype.localeCompare = localeCompare; Intl.Collator = Collator; },
  };
}

/** The environment of a child process whose system language is `lang`, for example `da_DK.UTF-8`. */
export function environmentWithLanguage(lang: string): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !/^(LANG|LANGUAGE|LC_.*)$/.test(name));
  return { ...Object.fromEntries(kept), LANG: lang };
}
