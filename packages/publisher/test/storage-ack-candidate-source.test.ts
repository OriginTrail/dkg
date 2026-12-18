import { describe, expect, it } from 'vitest';
import {
  ACK_CANDIDATE_SOURCE_DEFAULT,
  resolveACKCandidateSource,
  resolveStorageAckTiming,
} from '../src/storage-ack-timing.js';

describe('StorageACK candidate source', () => {
  it('defaults to the sharding table and leaves the resolved timing shape alone when unset', () => {
    expect(ACK_CANDIDATE_SOURCE_DEFAULT).toBe('sharding-table');
    const timing = resolveStorageAckTiming({});
    expect('candidateSource' in timing).toBe(false);
    expect(resolveACKCandidateSource(timing.candidateSource, undefined)).toBe('sharding-table');
  });

  it('keeps a configured source and rejects an unknown one', () => {
    expect(resolveStorageAckTiming({ candidateSource: 'connected' }).candidateSource).toBe('connected');
    expect(resolveStorageAckTiming({ candidateSource: 'sharding-table' }).candidateSource).toBe('sharding-table');
    expect(() => resolveStorageAckTiming({ candidateSource: 'everyone' as never }, 'storageAck'))
      .toThrow('storageAck.candidateSource must be "sharding-table" or "connected"');
  });

  it('lets DKG_ACK_CANDIDATE_SOURCE win over config and ignores an unknown value', () => {
    expect(resolveACKCandidateSource('sharding-table', 'connected')).toBe('connected');
    expect(resolveACKCandidateSource('connected', ' Sharding-Table ')).toBe('sharding-table');
    expect(resolveACKCandidateSource('connected', 'everyone')).toBe('connected');
    expect(resolveACKCandidateSource(undefined, '')).toBe('sharding-table');
  });
});
