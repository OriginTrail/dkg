// The fixture node as a buyer, beyond the sample answers of fixtures.ts: the
// access it gives from its accounts and the access it asked for, as its
// account reads carry them, the account a browser wallet adds it to, and a
// statement per epoch. Simulated changes live in the buyer part of the
// fixture node's memory.
import { FIXTURE_IDS, amount, fundedScenario, hex, tracWei, txHash, type FixtureScenario, type FixtureWorld } from './fixtures.js';
import type { Account, AccountsAnswer, Consent, ConsentSigned, Funding, Grant } from './types.js';
import type { SampleWalletSend, Statement, StatementsAnswer, WalletAccountsAnswer, WalletGrantPrepared, WalletGrantRequest, WalletTx } from './pending-types.js';

const I = FIXTURE_IDS;
import { SAMPLE_OWNER } from './fixture-mode.js';

/** A grant this node gave from one of its accounts to another node's buyer wallet. */
interface GivenGrant {
  accountId: string;
  buyer: string;
  buyerName: string | null;
  maxCostPerEpoch: string;
  expiresAt: number;
  usedThisEpoch: string;
}

export interface BuyerMemory {
  /** Grants this node gave, as changed: by account and buyer. Absent: the sample's. */
  given: GivenGrant[] | null;
  /** Consents this node signed for other owners' accounts. */
  asked: ConsentSigned[];
  /** The sample browser wallet's accounts, as the fixture's chain holds them. */
  walletChain: Map<string, WalletAccount>;
}

/**
 * One account the sample browser wallet owns: its terms, whether its service spending is on, its grant nonce (which a
 * consent is signed at), the grant to this node's buyer wallet once the owner added it, and the consent prepared last.
 */
interface WalletAccount {
  discountBps: number;
  baseRemaining: string;
  serviceSpending: boolean;
  nonce: number;
  grant: { maxCostPerEpoch: string; expiresAt: number } | null;
  prepared: { nonce: number; maxCostPerEpoch: string; expiresAt: number } | null;
  /** Its owner changes the account's grants elsewhere once, right after the first consent is prepared. */
  movesOnce: boolean;
}

/** The sample wallet's accounts: one ready, one whose service spending is off, one whose grants change while it signs. */
function sampleWalletChain(): Map<string, WalletAccount> {
  const a = (discountBps: number, trac: string, serviceSpending: boolean, nonce: number, movesOnce = false): WalletAccount => ({
    discountBps, baseRemaining: tracWei(trac).toString(), serviceSpending, nonce, grant: null, prepared: null, movesOnce,
  });
  return new Map([['12', a(1_500, '300', true, 0)], ['13', a(1_000, '120', false, 3)], ['14', a(2_000, '80', true, 1, true)]]);
}

export const freshBuyerMemory = (): BuyerMemory => ({ given: null, asked: [], walletChain: sampleWalletChain() });

function sampleGiven(world: FixtureWorld): GivenGrant[] {
  const g = (buyer: string, buyerName: string, limit: string, days: number, used: string): GivenGrant => ({
    accountId: '7', buyer, buyerName, maxCostPerEpoch: tracWei(limit).toString(), expiresAt: world.now + days * 86_400, usedThisEpoch: tracWei(used).toString(),
  });
  return [g(hex('d1', 20), 'edge-lab-2', '5', 28, '1.2'), g(hex('d2', 20), 'agent-runner', '2', 12, '0')];
}

function sampleAsked(world: FixtureWorld): ConsentSigned[] {
  const asked = (accountId: string, limit: string, ageDays: number, state: ConsentSigned['state'], nonce: string): ConsentSigned => {
    const consent: Consent = {
      terms: { accountId, buyer: I.buyerWallet, maxCostPerEpoch: tracWei(limit).toString(), expiresAt: world.now + 60 * 86_400, nonce },
      digest: hex(`9${accountId.slice(-1)}`, 32), buyerSignature: hex('9b', 64),
    };
    return { accountId, at: world.now - ageDays * 86_400, ...amount('maxCostPerEpoch', tracWei(limit)), expiresAt: world.now + 60 * 86_400, state, consent };
  };
  // Account 11's owner changed its grants after this node signed, so that consent can no longer be added.
  return [asked('9', '10', 2, 'waiting', '0'), asked('11', '4', 6, 'stale', '2')];
}

/** A grant this node gave, as the account read lists it among the account's buyer wallets. */
function grantOf(g: GivenGrant, now: number): Grant {
  return {
    buyer: g.buyer, ...amount('maxCostPerEpoch', BigInt(g.maxCostPerEpoch)), expiresAt: g.expiresAt, revokedAt: 0, live: g.expiresAt > now,
    ...amount('usedThisEpoch', BigInt(g.usedThisEpoch)), buyerName: g.buyerName,
  };
}

/** The accounts as the node reads them: those it owns list the grants it gave to other nodes, with their use this epoch. */
export function accountsWith(world: FixtureWorld, memory: BuyerMemory, accounts: Account[]): Account[] {
  const given = memory.given ?? sampleGiven(world);
  return accounts.map((a) => {
    if (!a.ownedByNode) return a;
    // This node's own grant: its plan pays from the wallet this epoch, so it took nothing from the account.
    const own = a.buyerWallets.filter((g) => g.buyer.toLowerCase() === I.buyerWallet).map((g) => ({ ...g, ...amount('usedThisEpoch', 0n), buyerName: null }));
    return { ...a, buyerWallets: [...own, ...given.filter((g) => g.accountId === a.accountId).map((g) => grantOf(g, world.now))] };
  });
}

/** The account read, with the grants this node gave and the consents it signed. */
export function accountsAnswerWith(world: FixtureWorld, memory: BuyerMemory, answer: AccountsAnswer): AccountsAnswer {
  return { ...answer, accounts: accountsWith(world, memory, answer.accounts), consents: [...memory.asked, ...sampleAsked(world).filter((s) => !memory.asked.some((m) => m.accountId === s.accountId))] };
}

/** A grant to another buyer added, changed or removed through the node's own account routes. */
export function giveGrant(world: FixtureWorld, memory: BuyerMemory, accountId: string, buyer: string, terms: { maxCostPerEpoch?: string; expiresAt?: number } | null): void {
  const list = (memory.given ?? sampleGiven(world)).filter((g) => !(g.accountId === accountId && g.buyer.toLowerCase() === buyer.toLowerCase()));
  if (terms) {
    const before = (memory.given ?? sampleGiven(world)).find((g) => g.accountId === accountId && g.buyer.toLowerCase() === buyer.toLowerCase());
    list.push({
      accountId, buyer, buyerName: before?.buyerName ?? null, maxCostPerEpoch: BigInt(terms.maxCostPerEpoch ?? before?.maxCostPerEpoch ?? '0').toString(),
      expiresAt: terms.expiresAt ?? before?.expiresAt ?? world.now, usedThisEpoch: before?.usedThisEpoch ?? '0',
    });
  }
  memory.given = list;
}

/** A consent this node signed for another owner's account: the request it made. */
export function askGrant(world: FixtureWorld, memory: BuyerMemory, consent: Consent): void {
  memory.asked = [{
    accountId: consent.terms.accountId, at: world.now, ...amount('maxCostPerEpoch', BigInt(consent.terms.maxCostPerEpoch)), expiresAt: consent.terms.expiresAt, state: 'waiting', consent,
  }, ...memory.asked.filter((a) => a.accountId !== consent.terms.accountId)];
}

/** The accounts a browser wallet owns, as the node reads them on chain: none but the sample wallet's. */
export function walletAccounts(world: FixtureWorld, memory: BuyerMemory, owner: string): WalletAccountsAnswer {
  if (owner.toLowerCase() !== SAMPLE_OWNER) return { owner, accounts: [] };
  return {
    owner,
    accounts: [...memory.walletChain].map(([accountId, a]) => ({
      accountId, discountBps: a.discountBps, serviceCapable: a.serviceSpending, serviceSpending: a.serviceSpending, ...amount('baseRemaining', BigInt(a.baseRemaining)),
      grantNonce: String(a.nonce),
      grant: a.grant ? { ...amount('maxCostPerEpoch', BigInt(a.grant.maxCostPerEpoch)), expiresAt: a.grant.expiresAt, live: a.grant.expiresAt > world.now } : null,
    })),
  };
}

/**
 * What the owner's wallet sends to add this node's buyer wallet: service spending turned on first when it is off,
 * then the grant with this node's consent, signed at the account's grant nonce now. Nothing is sent here.
 */
export function prepareWalletGrant(world: FixtureWorld, memory: BuyerMemory, accountId: string, r: WalletGrantRequest): WalletGrantPrepared | null {
  const a = memory.walletChain.get(accountId);
  if (!a || r.owner.toLowerCase() !== SAMPLE_OWNER) return null;
  const consent = world.consent(accountId, r.maxCostPerEpoch, r.expiresAt);
  consent.terms.nonce = String(a.nonce);
  a.prepared = { nonce: a.nonce, maxCostPerEpoch: r.maxCostPerEpoch, expiresAt: r.expiresAt };
  if (a.movesOnce) { a.nonce += 1; a.movesOnce = false; }
  const tx = (purpose: WalletTx['purpose'], to: string, data: string): WalletTx => ({ purpose, to, data, value: '0' });
  return {
    accountId, owner: r.owner, chainId: world.contracts.chainId, consent, fromEpoch: world.epoch + 1,
    transactions: [
      ...(a.serviceSpending ? [] : [tx('service-spending', world.contracts.addresses.DKGPublishingConvictionNFT, hex('5e', 36))]),
      tx('add-buyer', world.contracts.grantDomain.verifyingContract, hex('ad', 164)),
    ],
  };
}

/**
 * A transaction the sample browser wallet sends, carried out on the fixture's chain: service spending turned on, or the
 * grant added, which the contract refuses when the account's grant nonce has moved past the consent's.
 */
export function sampleWalletSend(memory: BuyerMemory, send: SampleWalletSend): { txHash: string; landed: boolean } | null {
  const a = memory.walletChain.get(send.accountId);
  if (!a) return null;
  if (send.purpose === 'service-spending') {
    a.serviceSpending = true;
    return { txHash: txHash(0xd6), landed: true };
  }
  const p = a.prepared;
  if (!p || p.nonce !== a.nonce) return { txHash: txHash(0xd8), landed: false };
  a.grant = { maxCostPerEpoch: p.maxCostPerEpoch, expiresAt: p.expiresAt };
  a.nonce += 1;
  a.prepared = null;
  return { txHash: txHash(0xd7), landed: true };
}

/** The accounts a browser wallet added this node to, as the funding and account reads list them. */
export function walletAccountsAdded(memory: BuyerMemory): Account[] {
  return [...memory.walletChain].filter(([, a]) => a.grant).map(([accountId, a]) => {
    const grant = { buyer: I.buyerWallet, ...amount('maxCostPerEpoch', BigInt(a.grant!.maxCostPerEpoch)), expiresAt: a.grant!.expiresAt, revokedAt: 0, live: true };
    return {
      accountId, ownedByNode: false, serviceCapable: a.serviceSpending, discountBps: a.discountBps,
      window: { index: 2, ...amount('baseRemaining', BigInt(a.baseRemaining)), ...amount('topUpBuffer', tracWei('50')), expired: false },
      grant, buyerWallets: [grant], publisherWallets: [SAMPLE_OWNER],
    };
  });
}

/** The funding read with the accounts a browser wallet added. */
export function fundingWith(f: Funding, added: Account[]): Funding {
  return added.length ? { ...f, accounts: [...f.accounts, ...added] } : f;
}

export function statements(scenario: FixtureScenario, world: FixtureWorld): StatementsAnswer {
  if (!fundedScenario(scenario) && scenario !== 'ended') return { statements: [] };
  const wallet = { kind: 'wallet' as const };
  const account = { kind: 'account' as const, accountId: '7', discountBps: 1_000 };
  const line = (serviceId: string, seller: number, calls: number, counted: string, tx: number[]) =>
    ({ serviceId, seller, calls, ...amount('counted', tracWei(counted)), txs: tx.map(txHash) });
  const st = (epoch: number, final: boolean, source: Statement['source'], paid: string, value: string, counted: string, held: string, calls: number, lines: Statement['lines']): Statement => ({
    epoch, final, source, ...amount('paid', tracWei(paid)), ...amount('value', tracWei(value)), ...amount('counted', tracWei(counted)), ...amount('held', tracWei(held)),
    ...amount('unused', final ? tracWei(value) - tracWei(counted) : 0n), calls, lines,
  });
  const running = fundedScenario(scenario) ? [st(world.epoch, false, wallet, '5', '5', '1.37', '0.155', 8, [
    line(I.qwen14b, I.sellerA, 5, '0.72', [0xa1]), line(I.qwen7b, I.sellerA, 2, '0.18', [0xa2]), line(I.llama8b, I.sellerB, 1, '0.47', [0xa2, 0xa3]),
  ])] : [];
  return {
    statements: [
      ...running,
      st(world.epoch - 1, true, wallet, '5', '5', '4.62', '0', 214, [line(I.qwen14b, I.sellerA, 120, '2.81', [0x91, 0x92]), line(I.qwen7b, I.sellerB, 70, '1.31', [0x93]), line(I.llama8b, I.sellerB, 24, '0.5', [0x94])]),
      st(world.epoch - 2, true, account, '4.5', '5', '3.9', '0', 188, [line(I.qwen14b, I.sellerB, 140, '3.1', [0x95]), line(I.llama8b, I.sellerB, 48, '0.8', [0x96])]),
      st(world.epoch - 3, true, account, '4.5', '5', '4.95', '0', 251, [line(I.qwen14b, I.sellerA, 200, '4.2', [0x97, 0x98]), line(I.qwen7b, I.sellerA, 51, '0.75', [0x99])]),
    ],
  };
}
