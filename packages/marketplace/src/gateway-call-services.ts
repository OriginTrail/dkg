// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's call services (OT-RFC-27, calls.ts), beside its chat
 * completions: `GET /api/marketplace/v1/calls`, the call services offered
 * this epoch and those its subscription funds, each with what its offers say
 * of it and whether it is funded, and `POST /api/marketplace/v1/calls/run`,
 * one call, as `{ service, inputs }`.
 *
 * `service` is the call service's id, or a saved query's IRI. An operation is
 * called by its id, since its IRI names each of its approved programs: one
 * named by its IRI is refused with the ids its offers sell it under.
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
  callOutputOf,
  callTargetOf,
  catalogQueryServiceIdOf,
  type CallDefinition,
  type CallInputs,
} from './calls.js';
import type { CallOptions, CallShape, Gateway, GatewayAnswer, GatewayCaller, PreparedCall } from './gateway.js';
import type { CallOffer } from './offers-call.js';
import { amount } from './views.js';
import { WireError, callResponseFromWire } from './wire.js';

const fail = (status: number, code: string, message: string, more: Record<string, unknown> = {}): GatewayAnswer =>
  ({ status, body: { error: { code, message, type: 'marketplace' }, ...more } });

/** What a buyer gives a call: a saved query's parameters, or an operation's program, what it may run, and the bounds of its inputs. */
function takes(definition: CallDefinition) {
  if (definition.kind === 'catalog-query') return { parameters: definition.parameters };
  const { programIri, sourceHash, grants } = definition;
  return { programIri, sourceHash, grants, inputs: { type: 'array', maxBytes: CALL_LIMITS.operationInputBytes, maxDepth: CALL_LIMITS.operationInputDepth } };
}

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
    ...takes(definition),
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
  const byId = ethers.isHexString(call.service, 32);
  const serviceId = byId ? call.service.toLowerCase() : catalogQueryServiceIdOf(call.service);
  const named = byId ? undefined : call.service;
  const prepared: PreparedCall = { serviceId, prepare: (epoch) => callShapeOf(gateway, serviceId, named, call.inputs, epoch) };
  return gateway.paidCall(caller, prepared, options);
}

/**
 * A call's shape in `epoch`, from the definition the service's offers carry, or the answer that refuses the call.
 * `named` is the IRI the call named its service by, if it did: one that only operations sell is refused with their ids.
 */
async function callShapeOf(
  gateway: Gateway, serviceId: string, named: string | undefined, rawInputs: unknown, epoch: number,
): Promise<CallShape | GatewayAnswer> {
  const offers = await gateway.router.callOffersOf([epoch]);
  const offer = offers.find((o) => o.serviceId === serviceId);
  if (!offer && named !== undefined) {
    const operations = offers.filter((o) => o.definition.kind === 'graph-operation' && o.target === named).map((o) => o.serviceId);
    if (operations.length > 0) {
      return fail(400, 'service_id_required', 'an operation is called by its service id', { serviceIds: [...new Set(operations)].sort() });
    }
  }
  if (!offer) return fail(404, 'unknown_service', 'no seller offers this call service in this epoch', { serviceId });
  const { definition } = offer;
  let inputs: CallInputs;
  try {
    inputs = callInputsOf(definition, rawInputs);
  } catch (err) {
    return fail(400, 'bad_inputs', err instanceof WireError ? err.message : 'the inputs do not fit the call service');
  }
  const shape: CallShape<{ kind: 'call'; output: unknown }> = {
    serviceId,
    serviceClass: SERVICE_CLASS_QUERY,
    maxUnits: 1n,
    needs: { call: true },
    json: JSON.stringify({ inputs }),
    read: callResponseFromWire,
    commitmentOf(result) {
      // An output not of its kind's shape, with anything else in it, or past what any offer may state, commits to
      // nothing a receipt can. The output checked is the one hashed, and the one the call answers with; a seller's
      // output that cannot be hashed is a receipt that fails, never an error.
      try {
        return callCommitmentOf(definition, inputs, callOutputOf(definition, result.output, CALL_LIMITS));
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
