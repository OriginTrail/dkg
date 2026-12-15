import {
  CALL_OFFERS,
  MODEL_OFFERS,
  OfferJob,
  type CallServiceOffer,
  type OfferJobDeps,
  type OfferedCall,
  type OfferedService,
  type ServiceOffer,
} from '../../src/index.js';
declare const modelDeps: Omit<OfferJobDeps<OfferedService, ServiceOffer>, 'kind'>;
declare const callDeps: Omit<OfferJobDeps<OfferedCall, CallServiceOffer>, 'kind'>;
void new OfferJob({ ...modelDeps, kind: MODEL_OFFERS });
void new OfferJob({ ...callDeps, kind: CALL_OFFERS });
// @ts-expect-error A job is given the kind of offer it keeps: models' are not the default.
void new OfferJob(modelDeps);
// @ts-expect-error A job of call services' offers cannot keep them as models' offers.
void new OfferJob<OfferedCall, CallServiceOffer>({ ...callDeps, kind: MODEL_OFFERS });
// @ts-expect-error Nor a job of models' offers as call services'.
void new OfferJob<OfferedService, ServiceOffer>({ ...modelDeps, kind: CALL_OFFERS });
