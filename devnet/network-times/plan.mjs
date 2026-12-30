#!/usr/bin/env node
// plan.mjs WHAT [NAMES] [TIMES] [outputs]: the machines of one run as JSON, one object per machine; `old` is the older release that a machine needs.
// With "outputs": what the workflow's other jobs need, as name=value lines. Trial branch only.
//   kpis     the times of three Edges, TIMES networks (6) of each version
//   updates  only the publishing part of kpis, four times in each of TIMES networks (10) of each version: how soon the other nodes have a new version
//   private  how soon a new member of a private graph has thirty assets that are published at once, with delays between the nodes, TIMES networks (8) of each version
//   moved    how soon a node works again with one that has a new address, and what one that is gone costs it, TIMES networks (4) of each version
//   timeout  shares and publishes into a private graph before and after one update of the author's store ran out of time, TIMES networks (3) of each version
import { PREVIOUS } from './versions.mjs';

const [what, names = '', timesText = '', form = ''] = process.argv.slice(2), usual = { kpis: 6, updates: 10, private: 8, moved: 4, timeout: 3 }[what];
if (!usual) throw new Error('usage: plan.mjs kpis|updates|private|moved|timeout [NAMES] [TIMES] [outputs]');
const wanted = names.split(/[\s,]+/).filter(Boolean), layouts = [{ name: 'old', layout: `all:${PREVIOUS}`, old: PREVIOUS }, { name: 'new', layout: '', old: '' }];
const unknown = wanted.filter((name) => !layouts.some((one) => one.name === name));
if (unknown.length) throw new Error(`unknown: ${unknown.join(', ')}. Known: old new`);
const times = Number(timesText || usual);
if (!Number.isInteger(times) || times < 1 || times > 10) throw new Error('times must be a whole number from 1 to 10');
// Old and new in turns, so that both meet the same hour.
const jobs = Array.from({ length: times }, (_, i) => layouts.filter(({ name }) => !wanted.length || wanted.includes(name))
  .map(({ name, layout, old }) => ({ name: `kpi-${name}-${i + 1}`, what, layout, old, step: 110, timeout: 170 }))).flat();
console.log(form === 'outputs' ? `jobs=${JSON.stringify(jobs)}\nreleases=${JSON.stringify([...new Set(jobs.map(({ old }) => old).filter(Boolean))])}` : JSON.stringify(jobs));
