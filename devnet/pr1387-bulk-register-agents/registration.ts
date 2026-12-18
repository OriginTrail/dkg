import { ethers } from 'ethers';
import { contractInterface } from '../_bootstrap/contracts.js';

/** The bulk call can bubble up the storage contract's duplicate registration error. */
export function bulkRegistrationInterface(): ethers.Interface {
  const logic = contractInterface('PublishingConviction');
  const error = contractInterface('PublishingConvictionStorage').getError('AgentAlreadyRegistered');
  if (!error) throw new Error('Missing registration error in PublishingConvictionStorage');
  return new ethers.Interface([...logic.fragments, error]);
}
