// Example operations for pipe-delimited invoice text. Monetary arithmetic uses para (1/100 RSD).
function amount(text: string) {
  if (!/^(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}$/.test(text)) throw new Error('Invalid RSD amount');
  const value = Number(text.replace(/[.,]/g, ''));
  if (!Number.isSafeInteger(value)) throw new Error('Amount outside supported range');
  return value;
}

function rows(text: string) {
  if (typeof text !== 'string' || text.length > 8192) throw new Error('Expected a short invoice');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 100) throw new Error('Too many invoice rows');
  return lines;
}
export function items(text: string) {
  const lines = rows(text);
  if (!lines[0]?.startsWith('Račun ')) throw new Error('Expected Serbian invoice text');
  const items = lines
    .filter((line) => line.includes('|'))
    .map((line) => {
      const fields = line.split('|').map((value) => value.trim());
      if (fields.length !== 3 || !fields[0] || !/^[1-9]\d{0,5}$/.test(fields[1]))
        throw new Error('Invalid item');
      const quantity = Number(fields[1]),
        unit = amount(fields[2]),
        value = quantity * unit;
      if (!Number.isSafeInteger(value)) throw new Error('Invalid line total');
      return { description: fields[0], quantity, unitRsd: unit / 100, lineRsd: value / 100 };
    });
  if (!items.length) throw new Error('No invoice items');
  const sum = items.reduce((total, item) => total + Math.round(item.lineRsd * 100), 0);
  if (!Number.isSafeInteger(sum)) throw new Error('Invalid total');
  return { invoice: lines[0].slice(6), items, totalRsd: sum / 100 };
}
export function total(text: string) {
  const row = rows(text).find((line) => line.startsWith('Ukupno: '));
  if (!row || !row.endsWith(' RSD')) throw new Error('Missing total');
  return { totalRsd: amount(row.slice(8, -4)) / 100 };
}
export function supplier(text: string) {
  const row = rows(text).find((line) => line.startsWith('Dobavljač: '));
  if (!row) throw new Error('Missing supplier');
  return { supplier: row.slice('Dobavljač: '.length) };
}
export function english(text: string) {
  const [header, ...lines] = rows(text);
  if (!header.startsWith('Invoice ')) throw new Error('Expected English invoice text');
  return { invoice: header.slice(8), lines: lines.filter((line) => line.includes('|')) };
}
