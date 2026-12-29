// SPDX-License-Identifier: Apache-2.0

/** The author's statement in a share message: versions that do not know the field read the share all the same. */
import protobuf from 'protobufjs';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceCASConditionSchema, WorkspaceManifestEntrySchema, WorkspacePublishRequestSchema, decodeWorkspacePublishRequest,
  encodeWorkspacePublishRequest, type WorkspacePublishRequestMsg,
} from '../src/proto/workspace.js';

/** The message without the field: 1 to 21. */
const earlier = new protobuf.Type('WorkspacePublishRequest');
for (const { name, id, type, rule } of WorkspacePublishRequestSchema.fieldsArray) {
  if (id <= 21) earlier.add(new protobuf.Field(name, id, type, rule));
}
for (const nested of [WorkspaceManifestEntrySchema, WorkspaceCASConditionSchema]) {
  const copy = new protobuf.Type(nested.name);
  for (const { name, id, type, rule } of nested.fieldsArray) copy.add(new protobuf.Field(name, id, type, rule));
  earlier.add(copy);
}

const STATEMENT = new Uint8Array(64).fill(7);
const share = (authorStatement?: Uint8Array): WorkspacePublishRequestMsg => ({
  contextGraphId: 'graph', nquads: new Uint8Array([1, 2, 3]), manifest: [], publisherPeerId: 'peer', shareOperationId: 'op', timestampMs: 1_800_000_000_000,
  subGraphName: 'reports', contentScopeVersion: 2, kaUal: 'did:dkg:evm:31337/0x1111111111111111111111111111111111111111/7', assertionVersion: '1',
  publicTripleCount: 1, privateTripleCount: 0, accessPolicy: 'allowList', allowedPeers: ['a', 'b'], assertionName: 'name', authorSeal: new Uint8Array([4, 5]),
  ...(authorStatement ? { authorStatement } : {}),
});

describe('the author\'s statement in a share message', () => {
  it('comes back as it was sent, and is empty when there is none', () => {
    expect(new Uint8Array(decodeWorkspacePublishRequest(encodeWorkspacePublishRequest(share(STATEMENT))).authorStatement!)).toEqual(STATEMENT);
    expect(decodeWorkspacePublishRequest(encodeWorkspacePublishRequest(share())).authorStatement?.length ?? 0).toBe(0);
  });

  it('adds 67 bytes, and a version that does not know it reads every other field', () => {
    const [withOne, without] = [encodeWorkspacePublishRequest(share(STATEMENT)), encodeWorkspacePublishRequest(share())];
    expect(withOne.length - without.length).toBe(67);
    expect(earlier.toObject(earlier.decode(withOne))).toEqual(earlier.toObject(earlier.decode(without)));
    expect(Buffer.from(earlier.encode(earlier.decode(without)).finish()).equals(Buffer.from(without))).toBe(true);
  });
});
