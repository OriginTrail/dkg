import { readFileSync } from 'node:fs';
const short = (s) => String(s).replaceAll('http://www.w3.org/2001/XMLSchema#', '').slice(0, 90);
const [a, b, name] = process.argv.slice(2); const A = JSON.parse(readFileSync(a)); const B = JSON.parse(readFileSync(b));
console.log(`RESULT ${name}: rows ${short(A.rows)} then ${short(B.rows)}`); let same = 0;
A.got.forEach((x, i) => { const y = B.got[i]; const blank = x.written.startsWith('_:');
  if (blank ? y.back.length === 1 : JSON.stringify(x) === JSON.stringify(y)) { same += 1; return; }
  console.log(`RESULT   ${short(x.written)} | read before ${short(x.back)} (found by value ${x.named}, same leaf ${x.leafAgrees}) | after ${short(y.back)} (${y.named}, ${y.leafAgrees})`); });
console.log(`RESULT   the same: ${same} of ${A.got.length}`);
