/**
 * Texts that another node or agent wrote (names, descriptions, chat, reasons), made safe to print in a
 * terminal or a log. They arrive as they were sent: a line break in one starts a row that looks like our
 * own, and an escape sequence reaches the terminal. Only what we print goes through here. The JSON output,
 * the API and the database keep the text as it is.
 */

/**
 * C0, DEL and C1 (`Cc`), the line and paragraph separators, and the characters that override the direction of
 * the text after them. The marks and joiners that Arabic, Hebrew, Persian and emoji are written with stay.
 */
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;

/** The longest name that `dkg send` and `dkg chat` look up; they take a longer one for a peer id. */
const NAME_MAX_LENGTH = 40;

/** A peer's JSON can hold anything where we expect a string. */
function asString(text: unknown): string {
  return typeof text === 'string' ? text : String(JSON.stringify(text));
}

/** The text on one line. Each control character shows as U+FFFD: dropped, it would make "a\nb" read as "ab". */
export function peerTextLine(text: unknown): string {
  return asString(text).replace(CONTROL_CHARACTERS, '\uFFFD');
}

/** A name on one line, cut to `maxLength` with an ellipsis. Not for ids and addresses, which must stay whole. */
export function peerName(name: unknown, maxLength = NAME_MAX_LENGTH): string {
  const line = peerTextLine(name);
  if (line.length <= maxLength) return line;
  // Do not end inside an emoji: on the first half of a surrogate pair, or on a joiner.
  return `${line.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF\u200D]+$/, '')}…`;
}

/**
 * A text that may have lines of its own. Every further line starts `indent` columns in with a bar, which
 * the text cannot leave out, so that a line break in it never starts a row of ours. A tab becomes spaces.
 */
export function peerTextLines(text: unknown, indent: number): string {
  return asString(text)
    .split(/\r\n?|\n/)
    .map((line) => peerTextLine(line.replace(/\t/g, '    ')))
    .join(`\n${' '.repeat(indent)}│ `);
}
