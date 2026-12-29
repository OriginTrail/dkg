// Captured events the way a node keeps them, and the questions of the events route.
import { random } from './lib.mjs';
import { contextGraphMetaUri, contextGraphDataUri, contextGraphPrivateUri, contextGraphVerifiableMemoryUri } from './epcis-build.mjs';
const E = 'https://gs1.github.io/EPCIS/', D = 'http://dkg.io/ontology/', X = 'http://www.w3.org/2001/XMLSchema#', T = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>', A = '0x2222222222222222222222222222222222222222';
const FAT = 60, r = random(3);
export const cg = (n, old, long) => `0x1111111111111111111111111111111111111111/events-${n}${old ? '-old' : ''}${long ? '-long' : ''}`, TYPES = ['ObjectEvent', 'ObjectEvent', 'ObjectEvent', 'AggregationEvent', 'TransformationEvent'], STEPS = ['shipping', 'receiving', 'commissioning', 'inspecting', 'packing'], graphs = new Map();
export const open = (n, old, long) => { const c = cg(n, old, long); graphs.set(c, new Set([contextGraphDataUri(c), contextGraphMetaUri(c), contextGraphPrivateUri(c)])); return c; };
/** One captured event with its document and two other things, 15 to 25 rows. */
export function capture(c, i, old) {
  const g = old ? contextGraphDataUri(c) : contextGraphVerifiableMemoryUri(c, `${A}/${i + 1}`), s = `<urn:uuid:${c.length}-${i}>`, type = TYPES[i % 5], rows = [], put = (a, p, o) => rows.push(`${a} ${p} ${o} <${g}> .`), e = (p, o) => put(s, `<${E}${p}>`, o);
  graphs.get(c).add(g); put(s, T, `<${E}${type}>`); if (!old) put(s, `<${D}epcisEventType>`, `<${E}${type}>`);
  e('eventTime', `"${new Date(1.7e12 + i * 600_000).toISOString()}"^^<${X}dateTimeStamp>`); e('eventTimeZoneOffset', '"+00:00"'); e('bizStep', `<https://ref.gs1.org/cbv/BizStep-${STEPS[r.int(5)]}>`); e('disposition', '<https://ref.gs1.org/cbv/Disp-in_progress>'); e('readPoint', `<urn:epc:id:sgln:0614141.${i % 20}.0>`); e('bizLocation', `<urn:epc:id:sgln:0614141.${i % 20}.1>`); e('action', '"OBSERVE"');
  const epc = (k) => `<urn:epc:id:sgtin:0614141.107346.${k}>`;
  if (type === 'AggregationEvent') { e('parentID', `<urn:epc:id:sscc:0614141.${i}>`); for (let k = 0; k < 4; k++) e('childEPCs', epc(i * 5 + k)); } else if (type === 'TransformationEvent') { for (let k = 0; k < (c.endsWith('-long') ? FAT : 2); k++) { e('inputEPCList', epc(i * 5 + k)); e('outputEPCList', epc(i * 5 + 100 + k)); } } else for (let k = 0; k < 4; k++) e('epcList', epc(i * 5 + k));
  if (i % 3 === 0) put(s, `<${D}epcis/shipmentId>`, `"shipment ${Math.floor(i / 30)}"`);
  const doc = `<urn:document:${c.length}-${i}>`; put(doc, T, `<${E}EPCISDocument>`); put(doc, `<${E}eventList>`, s); put(doc, `<${E}schemaVersion>`, '"2.0"'); put(`<urn:product:${i % 50}>`, T, '<https://schema.org/Product>'); put(`<urn:product:${i % 50}>`, '<https://schema.org/name>', `"product ${i % 50}"`);
  const ual = `<did:dkg:base:8453/${A}/${i + 1}>`, m = contextGraphMetaUri(c), meta = (p, o) => rows.push(`${ual} <${D}${p}> ${o} <${m}> .`);
  if (old) { meta('rootEntity', s); meta('batchId', `"${i}"^^<${X}integer>`); } else { meta('kaUal', ual); meta('assertionGraph', `<${g}>`); meta('assertionVersion', `"1"^^<${X}integer>`); meta('status', '"confirmed"'); }
  return rows;
}

export const t = (i) => new Date(1.7e12 + i * 600_000).toISOString(), ASK = (n) => ({ 'no filter': {}, 'eventType ObjectEvent': { eventType: 'ObjectEvent' }, 'eventType AggregationEvent': { eventType: 'AggregationEvent' }, 'eventType of another vocabulary, none there': { eventType: 'urn:epcis:CustomEvent' }, 'bizStep': { bizStep: 'shipping' }, 'eventType and bizStep': { eventType: 'ObjectEvent', bizStep: 'shipping' }, 'eventType and from, to': { eventType: 'ObjectEvent', from: t(n * 0.4), to: t(n * 0.6) }, 'from, to': { from: t(n * 0.4), to: t(n * 0.6) }, 'epc': { epc: 'urn:epc:id:sgtin:0614141.107346.51' }, 'anyEPC': { anyEPC: 'urn:epc:id:sgtin:0614141.107346.51' }, 'parentID': { parentID: 'urn:epc:id:sscc:0614141.13' }, 'action': { action: 'OBSERVE' }, 'shipmentId': { shipmentId: 'shipment 3' }, 'eventID': { eventID: null }, 'eventID and eventType': { eventID: null, eventType: 'ObjectEvent' } });
export const named = (q, c) => q.replace(/\s*WHERE \{/, `\n${[...graphs.get(c)].map((g) => `FROM NAMED <${g}>`).join(' ')} WHERE {`);
