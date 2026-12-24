/**
 * The wording of an error with its reason (DESIGN.md, Writing: an error says
 * what failed, with the detail when there is one).
 */

/** The reason as the end of a sentence: ": timed out.", or "." when there is none. */
export const errorDetail = (error: string | null | undefined): string => {
  const text = (error ?? '').trim().replace(/[.\s]+$/, '');
  // An abbreviation (API, HTTP) keeps its capitals.
  return text ? `: ${text.replace(/^[A-Z](?![A-Z])/, first => first.toLowerCase())}.` : '.';
};

/** What didn't work and the node's own reason: "Couldn’t approve 0x12ab…89ef: no pending join request found." */
export const couldNot = (action: string, error: unknown): string =>
  `Couldn’t ${action}${errorDetail(error instanceof Error ? error.message : String(error ?? ''))}`;
