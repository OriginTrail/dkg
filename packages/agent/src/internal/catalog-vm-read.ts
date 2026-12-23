// SPDX-License-Identifier: Apache-2.0
// Live publication and recovery must use the same per-store catalog read window.
export {
  withCatalogVmRead, withStableVmRead as withRecoveryVmRead, alreadyCurrentDuringSigning,
} from '@origintrail-official/dkg-publisher';
