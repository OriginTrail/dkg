// SPDX-License-Identifier: Apache-2.0
/**
 * A TypeScript run's failure as the Graph Computer reports it: marked as the
 * Program's own only when its host says the Program itself failed, and the
 * Graph Computer's own errors kept as they were. And a run's identity, which
 * takes the query semantics its caller pinned.
 */
import { describe, expect, it } from 'vitest';
import { TypeScriptProgramFailure } from '@origintrail-official/dkg-semantic-runtime';
import { typeScriptRunFailure } from '../src/semantic-runtime-typescript-execution.js';
import { typeScriptInvocationIdentity } from '../src/semantic-runtime-typescript-identity.js';
import { SemanticProgramError } from '../src/semantic-runtime-types.js';
import { hashParts } from '../src/semantic-runtime-values.js';

describe("a TypeScript run's failure", () => {
  it("is the Program's own when its host says so, with the message it gave", () => {
    expect(typeScriptRunFailure(new TypeScriptProgramFailure('no such line: A'))).toMatchObject({
      code: 'TYPESCRIPT_EXECUTION_FAILED', status: 422, message: 'no such line: A', programFailed: true,
    });
  });

  it('is not when its host or a call it made failed', () => {
    const failure = typeScriptRunFailure(new Error('TYPESCRIPT_WORKER_EXITED: null'));
    expect(failure).toMatchObject({ code: 'TYPESCRIPT_EXECUTION_FAILED', message: 'TYPESCRIPT_WORKER_EXITED: null' });
    expect(failure.programFailed).toBeUndefined();
  });

  it("is the Graph Computer's own error as it was, or the effect it cannot vouch for", () => {
    const own = new SemanticProgramError('PROGRAM_CALL_BUDGET_EXCEEDED', 'Program tree exceeds its call budget', 403);
    const uncertain = new SemanticProgramError('INVOCATION_REQUIRES_RECONCILIATION', 'Original effects still require reconciliation', 409);
    expect(typeScriptRunFailure(own)).toBe(own);
    expect(typeScriptRunFailure(own, uncertain)).toBe(own);
    expect(typeScriptRunFailure(new TypeScriptProgramFailure('no such line: A'), uncertain)).toBe(uncertain);
    expect(own.programFailed).toBeUndefined();
  });
});

describe("a TypeScript run's identity", () => {
  const digest = `0x${'ab'.repeat(32)}`;
  it('takes the query semantics its caller pinned, so a run under others shares no execution; unpinned, it is as before', () => {
    const unpinned = typeScriptInvocationIdentity(digest, '0xCALLER', '["A"]');
    expect(unpinned).toBe(hashParts(['typescript-v1', digest, '0xcaller', '["A"]']));
    const perAsset = typeScriptInvocationIdentity(digest, '0xCALLER', '["A"]', [], 'per-asset');
    const merged = typeScriptInvocationIdentity(digest, '0xCALLER', '["A"]', [], 'merged');
    expect(new Set([unpinned, perAsset, merged]).size).toBe(3);
    // A child's, under its ancestors, too.
    expect(typeScriptInvocationIdentity(digest, '0xCALLER', '["A"]', ['cg\0urn:x:parent'], 'per-asset'))
      .not.toBe(typeScriptInvocationIdentity(digest, '0xCALLER', '["A"]', ['cg\0urn:x:parent']));
  });
});
