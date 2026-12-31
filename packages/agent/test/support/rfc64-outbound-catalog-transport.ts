// SPDX-License-Identifier: Apache-2.0
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import {
  Rfc64PublicCatalogTransportV1,
  type Rfc64PublicCatalogReplayOverloadRetryV1,
  type Rfc64PublicCatalogTransportOptionsV1,
} from '../../src/rfc64/public-catalog-transport-v1.js';

export type OutboundPolicy = NonNullable<Rfc64PublicCatalogTransportOptionsV1['authorizeCatalogOperation']>;

export type CatalogRouter = ConstructorParameters<typeof Rfc64PublicCatalogTransportV1>[0];

export function scriptedRouter(send: CatalogRouter['send']): CatalogRouter {
  return { register: () => {}, unregister: () => {}, send };
}

export function outboundTransport(
  transports: Rfc64PublicCatalogTransportV1[],
  router: CatalogRouter, authorizeCatalogOperation: OutboundPolicy,
  replayOverloadRetry?: Rfc64PublicCatalogReplayOverloadRetryV1,
): Rfc64PublicCatalogTransportV1 {
  const transport = new Rfc64PublicCatalogTransportV1(router, {
    controlObjects: { getVerifiedObject: async () => null },
    authorizeCatalogOperation,
    verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1,
    onCatalogHeadAvailable: async () => {},
    ...(replayOverloadRetry ? { replayOverloadRetry } : {}),
  });
  transports.push(transport);
  transport.start();
  return transport;
}
