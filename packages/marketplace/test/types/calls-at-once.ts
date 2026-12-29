import {
  Buyer, Gateway, resolveMarketplaceConfig, type BuyerDeps, type GatewayDeps, type ResolvedMarketplaceConfig,
} from '../../src/index.js';
declare const buyerDeps: Omit<BuyerDeps, 'config'>;
declare const gatewayDeps: Omit<GatewayDeps, 'turns'>;

// Configurations written before calls ran at once, which do not say how many do.
const config: ResolvedMarketplaceConfig = { enabled: true, buyerWallet: '0x', prefundLeadSeconds: 7_200, tickSeconds: 300 };
const buyer = new Buyer({ ...buyerDeps, config });
void new Buyer({ ...buyerDeps, config: { enabled: true, buyerWallet: '0x', prefundLeadSeconds: 7_200, tickSeconds: 300 } });
void new Gateway({ ...gatewayDeps, turns: { waitingPerKey: 4, calls: 16 } });
// What was resolved always says it.
const [ofBuyer, resolved]: [number, number] = [buyer.config.parallelCalls, resolveMarketplaceConfig({}, []).parallelCalls];
void [ofBuyer, resolved];
