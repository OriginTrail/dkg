/**
 * Texts as they can stand in one line of N-Quads, each with what is special about it. The line
 * readers of the publisher and the agent have to read every one to its end.
 */
export const NQUADS_TEXT_FORMS: ReadonlyArray<readonly [label: string, object: string]> = [
  ['an escaped quote', String.raw`"say \"hi\" now"`],
  ['an escaped backslash before the closing quote', String.raw`"C:\\data\\"`],
  ['an escaped backslash and an escaped quote at the end', String.raw`"a\\\""`],
  ['an escaped line break and an escaped tab', String.raw`"one\r\ntwo\tthree"`],
  ['a tab as it is', '"one\ttwo"'],
  ['a character beyond the 16-bit range', '"\u{1F600}"'],
  ['the escape of such a character', String.raw`"\U0001F600"`],
  ['a quote before a language tag', String.raw`"\"hi\" there"@en-GB`],
  ['a quote before a datatype', String.raw`"5\""^^<http://www.w3.org/2001/XMLSchema#string>`],
  ['what looks like the end of a line', '"a <urn:b> ."'],
];
