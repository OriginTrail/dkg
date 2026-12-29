// shape.cjs: when two SPARQL texts have the same form. Values may differ, but what an engine can treat differently stays in the form: the type of a literal and
// how it is written, relative and unusual IRIs, one row against several, zero against another number, and every variable.
const { createHash } = require('node:crypto');
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const iri = (text) => { const s = text.slice(1, -1); return !/^[a-z][a-z0-9+.-]*:/i.test(s) ? '<rel>' : /[^\x21-\x7e]|[%\\^`{}|]/.test(s) ? '<odd>' : '<>'; };
function literal(whole, double, single, type, lang) {
  const s = double ?? single, name = type && type.replace(/^\^\^/, '').replace(/^<.*[#/]([^#/>]*)>$/, '$1');
  const odd = `${/\\/.test(s) ? 'e' : ''}${/[^\x00-\x7f]/.test(s) ? 'u' : ''}${/[\n\r\t]/.test(s) ? 'n' : ''}`;
  // A typed value counts with its spelling: digits as 0, everything else as it is.
  const value = s === '' ? 'empty' : name && !/string$|Literal$/.test(name) && s.length < 60 ? s.replace(/\d+/g, '0').replace(/[\s(){},;]/g, '_') : odd;
  return ` "${value}"${name ? `^^${name}` : ''}${lang ? '@' : ''} `;
}
const TOKEN = String.raw`(?:<[^<>\s]*>|"[^\s]*)`, distinct = (parts) => (parts.length < 2 ? parts.join(' ') : `[${[...new Set(parts)].sort().join(' | ')}]+`);
const LIST = new RegExp(`${TOKEN}(?: ,)?(?: ${TOKEN}(?: ,)?)+`, 'g'), ROWS = /\( [^()?]* \)(?: \( [^()?]* \))+/g, ROW = /\( [^()?]* \)/g;
const PART = String.raw`(?:<[^<>\s]*>|"[^\s]*|_:b|a|[\w-]*:[\w-]*)`, DATA = new RegExp(`${PART} ${PART} ${PART} \\.(?: ${PART} ${PART} ${PART} \\.)+`, 'g');
function form(text) {
  return text.replace(/<[^<>\s"]*>|"([^"\\]*(?:\\[\s\S][^"\\]*)*)"(\^\^(?:<[^<>\s]*>|[\w-]*:[\w-]+))?(@[\w-]+)?|'([^'\\]*(?:\\[\s\S][^'\\]*)*)'(\^\^(?:<[^<>\s]*>|[\w-]*:[\w-]+))?(@[\w-]+)?/g,
    (whole, d, dt, dl, s, st, sl) => (whole[0] === '<' ? ` ${iri(whole)} ` : literal(whole, d, s, dt ?? st, dl ?? sl)))
    .replace(/_:[\w.-]*\w/g, '_:b').replace(/([(){},;])/g, ' $1 ').replace(/\.(?=[\s}]|$)/g, ' . ')
    .replace(/(?<![\w?$:"^.-])\d+(?:\.\d+)?(?![\w:"])/g, (n) => (Number(n) === 0 ? '0' : n.includes('.') ? '1.5' : Number(n) > 2_147_483_647 ? 'BIG' : '9'))
    .replace(/\s+/g, ' ')
    .replace(DATA, (m) => distinct(m.split(/ \.(?: |$)/).filter(Boolean)) + ' .')
    .replace(ROWS, (m) => distinct(m.match(ROW).map((row) => row.replace(LIST, (l) => l))))
    .replace(LIST, (m) => distinct(m.split(/(?: ,)? (?=[<"])/).map((t) => t.replace(/ ,$/, '')))).trim();
}
/** The form without the notes about values and numbers of rows: only to look up the older version's counterpart. */
const wide = (shape) => shape.replace(/<rel>|<odd>/g, '<>').replace(/"[^\s"]*"\S*/g, '""').replace(/\[[^\]]*\]\+/g, '[]').replace(/\b(?:0|9|BIG|1\.5)\b/g, '0');
const LARGE = 200_000;
/** Texts that are longer are compared by their first part and by their size. */
function shapeOf(kind, text) {
  let shape = form(text.length > LARGE ? text.slice(0, LARGE).replace(/\S*$/, '') : text);
  if (text.length > LARGE) shape = `large ${Math.round(Math.log2(text.length))} ${shape}`;
  return { shape: hash(`${kind} ${shape}`), wide: hash(`${kind} ${wide(shape)}`) };
}
module.exports = { form, wide, shapeOf, hash };
