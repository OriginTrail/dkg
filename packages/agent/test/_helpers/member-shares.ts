// SPDX-License-Identifier: Apache-2.0

/** A member's node that keeps shares of one author, and a call that takes them. */
import { ethers } from 'ethers';
import { contextGraphSharedMemoryMetaUri, createOperationContext } from '@origintrail-official/dkg-core';
import { SHARE_STATEMENT_PREDICATE, compactShareStatement, shareStatementText, workspacePublicQuadsDigest, type ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { takeMemberProvenShares, type MemberProvenSharesInput } from '../../src/sync/requester/member-proven-shares.js';
import { composeSyncWorkAdmission } from '../../src/sync/work-admission.js';

export const [HERE, AUTHOR] = ['11', '22'].map((byte) => new ethers.Wallet(`0x${byte.repeat(32)}`)) as [ethers.Wallet, ethers.Wallet];
export const CG = `${HERE.address.toLowerCase()}/by-the-list`;
const META = contextGraphSharedMemoryMetaUri(CG);
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const DKG = 'http://dkg.io/ontology/';
const contentOf = (number: number): Quad[] => [{ subject: `urn:report:${number}`, predicate: 'http://schema.org/name', object: `"${number}"`, graph: '' }];

/** The head and the record of a share, stated by its author. */
async function rowsOf(number: number): Promise<Quad[]> {
  const terms: ShareStatementTerms = {
    contextGraphId: CG, kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/${number}`, assertionVersion: '1', publicDigest: workspacePublicQuadsDigest(contentOf(number)),
    publicTripleCount: 1, privateTripleCount: 0, timestampMs: Date.parse('2026-12-20T00:00:00.000Z'), publisherPeerId: 'peer', shareOperationId: `op-${number}`, accessPolicy: 'public', allowedPeers: [],
  };
  const statement = compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, terms)));
  const row = (subject: string) => ([name, value]: [string, string]): Quad => ({ subject, predicate: `${DKG}${name}`, object: `"${value}"`, graph: META });
  return [
    row(`${terms.kaUal}#dkg-swm-head`)(['shareOperationId', terms.shareOperationId]),
    ...Object.entries({
      contextGraphId: CG, kaUal: terms.kaUal, assertionVersion: '1', publicQuadsDigest: terms.publicDigest, publicQuadsCount: '1', publisherPeerId: 'peer',
      accessPolicy: 'public', publishedAt: '2026-12-20T00:00:00.000Z',
    }).map(row(`urn:dkg:share:${CG}:op-${number}`)),
    { subject: `urn:dkg:share:${CG}:op-${number}`, predicate: SHARE_STATEMENT_PREDICATE, object: `"${Buffer.from(statement).toString('base64url')}"`, graph: META },
  ];
}

export async function ask(shares: number, members: MemberProvenSharesInput['members'], onTaken: (taken: number) => void = () => {}, place?: MemberProvenSharesInput['place'], parts = 1, more: Partial<MemberProvenSharesInput> = {}) {
  const rows = (await Promise.all(Array.from({ length: shares }, (_, index) => rowsOf(index + 1)))).flat();
  const taken: string[] = [];
  const contents = new Map(Array.from({ length: shares }, (_, index) => [workspacePublicQuadsDigest(contentOf(index + 1)), contentOf(index + 1)]));
  const asked: string[] = [];
  let given = place?.offset ?? 0;
  const result = await takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: 'member-peer', contextGraphId: CG, deploymentId: DEPLOYMENT, members, ttlMs: 0, includeRootScope: true,
    createDeadline: () => Date.now() + 60_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), deleteCheckpoint: () => {}, store: new OxigraphStore(), place,
    fetchSyncPages: async (...[, , , , phase, , , options]) => {
      asked.push(phase);
      if (phase !== 'meta') {
        const quads = contents.get(options!.snapshotRef!)!;
        return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true, timedOut: false } as never;
      }
      const from = given;
      given = Math.min(rows.length, from + Math.ceil(rows.length / parts));
      const completed = given === rows.length;
      if (!completed) options!.shouldStopAfterPage!({ acceptedHeapBytesEstimate: Infinity } as never);
      return { quads: rows.slice(from, given), bytesReceived: 0, resumedFromOffset: from, rawResumedFromOffset: from, nextOffset: given, checkpointKey: phase, completed, timedOut: false } as never;
    },
    apply: async (terms) => {
      taken.push(terms.shareOperationId);
      onTaken(taken.length);
      return { applied: true };
    },
    ...more,
  });
  return { result, taken, asked };
}
