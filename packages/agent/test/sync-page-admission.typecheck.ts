import { fetchSyncPages } from '@origintrail-official/dkg-agent/dist/sync/requester/page-fetch.js';
import { sendSyncRequest } from '@origintrail-official/dkg-agent/dist/p2p/sync-transport.js';

// The published direct-page entry point derives admission from the deadline
// when a typed caller does not supply a private-job capability.
declare const directRequest: Omit<Parameters<typeof fetchSyncPages>[0], 'workAdmission'>;
void fetchSyncPages(directRequest);

// The published transport entry point preserves its pre-admission call shape.
declare const legacyTransportRequest: Omit<Parameters<typeof sendSyncRequest>[0], 'workAdmission'>;
void sendSyncRequest(legacyTransportRequest);

type Page = Awaited<ReturnType<typeof fetchSyncPages>>;
declare const completePage: Extract<Page, { completed: true }>;
// @ts-expect-error A refusal can accompany only an incomplete accepted prefix.
const contradictory: Page = { ...completePage, refusal: { reason: 'too-large' } };
void contradictory;
// @ts-expect-error Local yields cannot be remote refusals.
const local: Page = { ...completePage, completed: false, localYield: true, refusal: { reason: 'too-large' } };
// @ts-expect-error A deadline requires a refusal.
const standalone: Page = { ...completePage, completed: false, timedOut: true, resumeUntil: 10 };
void [local, standalone];
