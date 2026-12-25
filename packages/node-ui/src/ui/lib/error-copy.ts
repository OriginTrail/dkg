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

/** How the node refuses someone who isn't the curator. The rest of its text is full agent ids. */
export const CURATOR_ONLY = /Only the context graph (?:creator|curator) can /;

/**
 * What didn't work and why: "Couldn’t remove 0x12ab…89ef: timed out." When only the curator may
 * do it, `curatorAction` says so in plain words: "Only the curator can remove agents."
 */
export function couldNot(action: string, error: unknown, curatorAction?: string): string {
  const reason = error instanceof Error ? error.message : String(error ?? '');
  if (curatorAction && CURATOR_ONLY.test(reason)) return `Only the curator can ${curatorAction}.`;
  return `Couldn’t ${action}${errorDetail(reason)}`;
}
