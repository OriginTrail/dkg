import type { FinalizationRecoveryMaterializer, FinalizationReplayContext } from '../src/finalization-recovery-materializer.js';
import type { FinalizationRecoveryPreparedMaterialization } from '../src/finalization-recovery.js';

declare const materializer: FinalizationRecoveryMaterializer<FinalizationRecoveryPreparedMaterialization>;
declare const first: FinalizationReplayContext;
declare const second: FinalizationReplayContext;
const replay = materializer.forReplay(first);
void replay.prepare();
void replay.recoverVerifiedEvidence();
void replay.findExactVerifiedMemoryCopy();
// @ts-expect-error A bound replay cannot silently observe a different assertion.
void replay.findExactVerifiedMemoryCopy(second);
// @ts-expect-error Recovery consumes the context bound once by forReplay.
void replay.recoverVerifiedEvidence(second);
// @ts-expect-error Preparation also belongs to that replay identity.
void replay.prepare(second);
// @ts-expect-error Receipt recovery is replay-only.
void materializer.recoverVerifiedEvidence(first);
// @ts-expect-error Supersession observation is replay-only.
void materializer.findExactVerifiedMemoryCopy(first);
