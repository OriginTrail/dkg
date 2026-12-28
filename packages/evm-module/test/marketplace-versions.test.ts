// The version rules of the marketplace contracts, stated once in
// utils/marketplace-versions.ts: what each side of a ServiceSubscriptions and
// PublishingConviction pair needs of the other, and why. Step 000 of the deploy
// words its refusals from these results (test/deploy-conviction-service.test.ts),
// and the OT-RFC-27 scripts check a stack by them
// (test/rfc27-rehearsal-support.test.ts).

import { expect } from 'chai';

import { atLeastVersion, servicePairCheck, servicePairWorks } from '../scripts/rfc27/contracts';
import { versionAtLeast } from '../utils/conviction-service-deploy';
import { SERVICE_PAIR_BASE, SERVICE_PAIR_TIERS, servicePairGaps } from '../utils/marketplace-versions';
import type { AtLeast, ServicePairGaps } from '../utils/marketplace-versions';

/** The deploy's comparison: a missing part reads as 0. */
const deployAtLeast: AtLeast = (version, minimum) => {
  const [major, minor, patch] = minimum.split('.').map(Number);
  return versionAtLeast(version, [major, minor, patch]);
};

describe('@unit the version rules of the marketplace contracts', () => {
  it('list the releases of the pair oldest first, each later than the last on both sides, after the base the testnet started with; only the first binds one way', () => {
    expect(SERVICE_PAIR_BASE).to.deep.equal({ subscriptions: '1.2.0', publishing: '10.2.0' });
    expect(SERVICE_PAIR_TIERS.map((t) => [t.subscriptions, t.publishing, t.reason, t.twoWay])).to.deep.equal([
      ['1.3.0', '10.3.0', 'scheduledOptIn', false],
      ['1.4.0', '10.4.0', 'serviceBaseRemaining', true],
      ['1.5.0', '10.5.0', 'treasuryFee', true],
    ]);
    let last: { subscriptions: string; publishing: string } = SERVICE_PAIR_BASE;
    for (const tier of SERVICE_PAIR_TIERS) {
      expect(atLeastVersion(tier.subscriptions, last.subscriptions) && tier.subscriptions !== last.subscriptions).to.equal(true);
      expect(atLeastVersion(tier.publishing, last.publishing) && tier.publishing !== last.publishing).to.equal(true);
      last = tier;
    }
  });

  it('say what ServiceSubscriptions needs of PublishingConviction: the newest tier it reached, for the reason of the oldest tier the PublishingConviction misses', () => {
    const cases: [string, string, ServicePairGaps][] = [
      ['1.6.0', '10.5.0', {}],
      ['1.6.0', '10.4.0', { publishing: { needs: '10.5.0', reason: 'treasuryFee' } }],
      ['1.6.0', '10.3.0', { publishing: { needs: '10.5.0', reason: 'serviceBaseRemaining' } }],
      ['1.6.0', '10.2.0', { publishing: { needs: '10.5.0', reason: 'scheduledOptIn' } }],
      ['1.5.0', '10.4.0', { publishing: { needs: '10.5.0', reason: 'treasuryFee' } }],
      ['1.4.0', '10.3.0', { publishing: { needs: '10.4.0', reason: 'serviceBaseRemaining' } }],
      ['1.4.0', '10.2.0', { publishing: { needs: '10.4.0', reason: 'scheduledOptIn' } }],
      ['1.3.0', '10.2.0', { publishing: { needs: '10.3.0', reason: 'scheduledOptIn' } }],
      ['1.3.0', '10.3.0', {}],
      ['1.2.0', '10.2.0', {}],
    ];
    for (const [subscriptions, publishing, gaps] of cases) {
      for (const [name, atLeast] of [['deploy', deployAtLeast], ['scripts', atLeastVersion]] as const) {
        expect(servicePairGaps(subscriptions, publishing, atLeast), `${subscriptions} beside ${publishing} (${name})`).to.deep.equal(gaps);
      }
    }
  });

  it('say what PublishingConviction needs of ServiceSubscriptions by the two-way tiers alone: a 10.3.0 or later still goes with a build before 1.3.0, as the testnet kept them', () => {
    const cases: [string, string, ServicePairGaps][] = [
      ['1.2.0', '10.3.0', {}],
      ['1.2.0', '10.4.0', { subscriptions: { needs: '1.4.0', reasons: ['serviceBaseRemaining'] } }],
      ['1.3.0', '10.4.0', { subscriptions: { needs: '1.4.0', reasons: ['serviceBaseRemaining'] } }],
      ['1.4.0', '10.5.0', { subscriptions: { needs: '1.5.0', reasons: ['treasuryFee'] } }],
      ['1.3.0', '10.5.0', { subscriptions: { needs: '1.5.0', reasons: ['serviceBaseRemaining', 'treasuryFee'] } }],
      ['1.2.0', '10.10.0', { subscriptions: { needs: '1.5.0', reasons: ['serviceBaseRemaining', 'treasuryFee'] } }],
    ];
    for (const [subscriptions, publishing, gaps] of cases) {
      for (const [name, atLeast] of [['deploy', deployAtLeast], ['scripts', atLeastVersion]] as const) {
        expect(servicePairGaps(subscriptions, publishing, atLeast), `${subscriptions} beside ${publishing} (${name})`).to.deep.equal(gaps);
      }
    }
  });

  it('give the deploy and the scripts the same answer for every pair written major.minor.patch, and the scripts accept a pair exactly where neither side lacks anything', () => {
    const subscriptions = ['1.0.0', '1.2.0', '1.2.9', '1.3.0', '1.3.1', '1.4.0', '1.4.2', '1.5.0', '1.6.0', '1.10.0', '2.0.0'];
    const publishing = ['10.0.8', '10.1.0', '10.2.0', '10.3.0', '10.3.4', '10.4.0', '10.4.1', '10.5.0', '10.6.0', '10.10.0', '11.0.0'];
    for (const s of subscriptions) {
      for (const p of publishing) {
        const gaps = servicePairGaps(s, p, atLeastVersion);
        expect(servicePairGaps(s, p, deployAtLeast), `${s} beside ${p}`).to.deep.equal(gaps);
        expect(servicePairWorks(s, p), `${s} beside ${p}`).to.equal(gaps.publishing === undefined && gaps.subscriptions === undefined);
      }
    }
  });

  it("compare versions as the caller does: the deploy reads 10.4 as 10.4.0, and the scripts take it for no version at all", () => {
    expect(servicePairGaps('1.4.0', '10.4', deployAtLeast)).to.deep.equal({});
    expect(servicePairGaps('1.4.0', '10.4', atLeastVersion)).to.deep.equal({
      publishing: { needs: '10.4.0', reason: 'scheduledOptIn' },
    });
  });

  it("give the scripts' check a detail that names what each side needs", () => {
    expect(servicePairCheck('1.6.0', '10.5.0')).to.deep.equal({ ok: true, detail: '1.6.0 beside 10.5.0' });
    expect(servicePairCheck('1.6.0', '10.4.0')).to.deep.equal({
      ok: false,
      detail: '1.6.0 beside 10.4.0: ServiceSubscriptions 1.6.0 needs PublishingConviction 10.5.0 or later',
    });
    expect(servicePairCheck('1.4.0', '10.5.0')).to.deep.equal({
      ok: false,
      detail: '1.4.0 beside 10.5.0: PublishingConviction 10.5.0 needs ServiceSubscriptions 1.5.0 or later',
    });
  });
});
