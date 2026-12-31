// OT-RFC-27 script support: deployments/parameters.json, as the deploy reads
// it, through the deploy helper's own reader. The network is base_sepolia_v10
// ("testnet", with that network's overrides), unless RFC27_NETWORK names a
// mainnet that a rehearsal forks. Then it is "mainnet", with that network's
// overrides.

import * as fs from 'fs';

import { ParametersConfig, contractParameters } from '../../utils/helpers';

export const PARAMETERS_JSON = 'deployments/parameters.json';

/** The network, and its environment, whose parameters these reads take. */
export const PARAMETERS_NETWORK = process.env.RFC27_NETWORK ?? 'base_sepolia_v10';
export const PARAMETERS_ENVIRONMENT = PARAMETERS_NETWORK.endsWith('_mainnet') ? 'mainnet' : 'testnet';

/**
 * What parameters.json, as parsed, sets on the network for the first of
 * `keys` it holds on `contract`. Each key is the getter the deploy compares.
 * Of a list of values, the last is the one that stays set.
 */
export function expectedParameterIn(all: ParametersConfig, contract: string, keys: string[]): { key: string; value: bigint } | undefined {
  const parameters = contractParameters(all, PARAMETERS_ENVIRONMENT, PARAMETERS_NETWORK, contract);
  for (const key of keys) {
    const value: unknown = parameters[key]?.at(-1)?.desiredValue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return { key, value: BigInt(value) };
  }
  return undefined;
}

/** expectedParameterIn over deployments/parameters.json; it must set one of `keys`. */
export function requireParameter(contract: string, keys: string[]): { key: string; value: bigint } {
  const p = expectedParameterIn(JSON.parse(fs.readFileSync(PARAMETERS_JSON, 'utf8')) as ParametersConfig, contract, keys);
  if (!p) throw new Error(`${PARAMETERS_JSON} "${PARAMETERS_ENVIRONMENT}" sets none of ${keys.join(', ')} on ${contract}`);
  return p;
}

/**
 * requireParameter over the first of `contracts` that sets one of `keys`.
 * The marketplace settings move from their storages into ParametersStorage,
 * so a check names both places, ParametersStorage first.
 */
export function requireParameterIn(contracts: string[], keys: string[]): { contract: string; key: string; value: bigint } {
  const all = JSON.parse(fs.readFileSync(PARAMETERS_JSON, 'utf8')) as ParametersConfig;
  for (const contract of contracts) {
    const p = expectedParameterIn(all, contract, keys);
    if (p) return { contract, ...p };
  }
  throw new Error(`${PARAMETERS_JSON} "${PARAMETERS_ENVIRONMENT}" sets none of ${keys.join(', ')} on ${contracts.join(' or ')}`);
}
