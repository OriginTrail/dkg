export const pcaWriteAbi = [
  {
    type: 'function',
    name: 'createAccount',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'committedTRAC', type: 'uint96' },
      { name: 'primaryNode', type: 'uint72' },
    ],
    outputs: [{ name: 'accountId', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'topUp',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'accountId', type: 'uint256' },
      { name: 'amount', type: 'uint96' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'registerAgent',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'accountId', type: 'uint256' },
      { name: 'agent', type: 'address' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'setPrimaryNode',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'accountId', type: 'uint256' }, { name: 'newNode', type: 'uint72' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'deregisterAgent',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'accountId', type: 'uint256' },
      { name: 'agent', type: 'address' },
    ],
    outputs: [],
  },
] as const;
