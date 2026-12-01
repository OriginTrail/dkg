// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's call services (OT-RFC-27, calls.ts), beside its chat
 * completions: `GET /api/marketplace/v1/calls`, the call services offered
 * this epoch and those its subscription funds, each with what its offers say
 * of it and whether it is funded, and `POST /api/marketplace/v1/calls/run`,
 * one call, as `{ service, inputs }`.
 *
 * `service` is the call service's id, or the IRI it sells (a saved query's).
 * A call goes through the gateway's flow (gateway.ts) as its shape makes it:
 *   - the key's services are checked first, and then the call takes its
 *     place in the gateway before anything is read: its offers too;
 *   - its inputs are checked against the definition its offers carry before
 *     anything is signed, since a sent call holds its value until it lands;
 *   - it spends a budget of the query class, one unit at the seller's price;
 *   - it goes only to a seller whose offer of the service is a call offer;
 *   - its receipt must commit to the definition, the inputs sent and the
 *     output that came back (`callCommitmentOf`), and the output must be of
 *     its kind's shape, within the most any offer may state.
 * The answer is the output, and what the call cost, as a chat completion's is.
 */
import { ethers } from 'ethers';
import { SERVICE_CLASS_QUERY, subscriptionIdOf } from '@origintrail-official/dkg-chain';
import {
  CALL_LIMITS,
  callCommitmentOf,
  callInputsOf,
  callTargetOf,
  catalogQueryOutputOf,
  catalogQueryServiceIdOf,
  type CallInputs,
} from './calls.js';
import type { CallOptions, CallShape, Gateway, GatewayAnswer, GatewayCaller, PreparedCall } from './gateway.js';
import type { CallOffer } from './offers-call.js';
import { amount } from './views.js';
import { WireError, callResponseFromWire } from './wire.js';

const fail = (status: number, code: string, message: string, more: Record<string, unknown> = {}): GatewayAnswer =>
  ({ status, body: { error: { code, message, type: 'marketplace' }, ...more } });

/** What a call service's offers say of it: what it sells, its price range among its sellers, and whether it is funded. */
function serviceOf(serviceId: string, offers: readonly CallOffer[], funded: boolean) {
  const own = offers.filter((o) => o.serviceId === serviceId).sort((a, b) => (a.pricePerUnit < b.pricePerUnit ? -1 : a.pricePerUnit > b.pricePerUnit ? 1 : 0));
  if (own.length === 0) return { service_id: serviceId, sellers: 0, funded };
  const { definition } = own[0]!;
  return {
    id: callTargetOf(definition),
    object: 'call_service',
    service_id: serviceId,
    kind: definition.kind,
    name: definition.name,
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    contextGraphId: definition.contextGraphId,
    parameters: definition.parameters,
    sellers: own.length,
    ...amount('priceMin', own[0]!.pricePerUnit),
    ...amount('priceMax', own[own.length - 1]!.pricePerUnit),
    funded,
  };
}

/**
 * The call services (`GET /api/marketplace/v1/calls`): those offered this epoch, and those its subscription funds
 * that nobody offers now, by service id. A call service is funded by a query-class budget of this epoch's subscription.
 */
export async function callServicesView(gateway: Gateway): Promise<GatewayAnswer> {
  const chain = gateway.chain;
  const { epoch } = await chain.getEpochTimes();
  const id = subscriptionIdOf(gateway.buyerWallet, epoch);
  const budgets = (await chain.subscriptionExists(id)) ? await chain.getBudgets(id) : [];
  const funded = new Set(budgets.filter((b) => b.serviceClass === SERVICE_CLASS_QUERY).map((b) => b.serviceId.toLowerCase()));
  const offers = await gateway.router.callOffersOf([epoch]);
  const ids = [...new Set([...offers.map((o) => o.serviceId), ...funded])].sort();
  return { status: 200, body: { object: 'list', data: ids.map((serviceId) => serviceOf(serviceId, offers, funded.has(serviceId))) } };
}

/** One call to a call service (`POST /api/marketplace/v1/calls/run`): the module comment. */
export async function runCall(gateway: Gateway, caller: GatewayCaller, raw: unknown, options: CallOptions = {}): Promise<GatewayAnswer> {
  const call = raw as { service?: unknown; inputs?: unknown } | null;
  if (typeof call?.service !== 'string' || call.service === '') {
    return fail(400, 'bad_request', 'service is required: a call service id, or the IRI it sells');
  }
  const serviceId = ethers.isHexString(call.service, 32) ? call.service.toLowerCase() : catalogQueryServiceIdOf(call.service);
  const prepared: PreparedCall = { serviceId, prepare: (epoch) => callShapeOf(gateway, serviceId, call.inputs, epoch) };
  return gateway.paidCall(caller, prepared, options);
}

/** A call's shape in `epoch`, from the definition the service's offers carry, or the answer that refuses the call. */
async function callShapeOf(gateway: Gateway, serviceId: string, rawInputs: unknown, epoch: number): Promise<CallShape | GatewayAnswer> {
  const offer = (await gateway.router.callOffersOf([epoch])).find((o) => o.serviceId === serviceId);
  if (!offer) return fail(404, 'unknown_service', 'no seller offers this call service in this epoch', { serviceId });
  const { definition } = offer;
  let inputs: CallInputs;
  try {
    inputs = callInputsOf(definition, rawInputs);
  } catch (err) {
    return fail(400, 'bad_inputs', err instanceof WireError ? err.message : 'the inputs do not fit the query');
  }
  const shape: CallShape<{ kind: 'call'; output: unknown }> = {
    serviceId,
    serviceClass: SERVICE_CLASS_QUERY,
    maxUnits: 1n,
    needs: { call: true },
    body: { inputs },
    read: callResponseFromWire,
    commitmentOf(result) {
      // An output not of its kind's shape, with anything else in it, or past what any offer may state, commits to
      // nothing a receipt can. The output checked is the one hashed, and the one the call answers with; a seller's
      // output that cannot be hashed is a receipt that fails, never an error.
      try {
        return callCommitmentOf(definition, inputs, catalogQueryOutputOf(result.output, CALL_LIMITS));
      } catch {
        return '';
      }
    },
    answer: (result, served) => ({
      id: served.callId,
      object: 'call',
      created: served.receipt.completedAt,
      service: callTargetOf(definition),
      kind: definition.kind,
      output: result.output,
      marketplace: {
        callId: served.callId, serviceId, seller: Number(served.seller), units: Number(served.receipt.units),
        ...amount('value', served.receipt.valueWei), ...amount('budgetLeft', served.budgetLeft),
      },
    }),
  };
  return shape as CallShape;
}
