// SPDX-License-Identifier: Apache-2.0

/**
 * Adding a service the seller sells (OT-RFC-27), as the Operate pages do it: a model and its backend, for now; a
 * saved query or a Graph Computer program comes with the call services.
 *   - A test call: one call to the backend, as a buyer's would go, with a key pasted for it alone. Nothing is
 *     charged, listed or saved, and its answer is never logged.
 *   - Adding it: the service joins the node config's `marketplace` block, checked as the node checks the block when
 *     it starts, listed from an epoch after the running one (`listFromEpoch`). A pasted key goes to a file only the
 *     node's user reads, which the block names (`backend.apiKeyFile`); no answer returns it. The first service starts
 *     selling. The node reads the block when it starts, so it serves the service, and publishes its offer, only once it
 *     restarts: until then the service is answered as waiting for that (`waitsForRestart`).
 */
import { connectorOf, isSendableKey, type ConnectorSettings } from './connector.js';
import type { MarketplaceConfig, SellerServiceConfig } from './config.js';
import { serviceIdOf } from './offers.js';
import { PlanError } from './plan.js';
import { DEFAULT_BACKEND_TIMEOUT_MS, MAX_BACKEND_TIMEOUT_MS } from './seller.js';
import type { OfferingDetail } from './seller-reads.js';
import { amount } from './views.js';

/** A model service as the node's settings hold it (`marketplace.seller.services[]`). Its key is never part of it. */
export interface ModelServiceConfig {
  /** The model's URN; its keccak256 is the service id. */
  model: string;
  /** Wei per token, as a decimal string. */
  pricePerUnit: string;
  capacity?: number;
  provenance?: 'weights-pinned' | 'upstream-claimed';
  tools?: boolean;
  backend: Pick<ConnectorSettings, 'kind' | 'baseUrl' | 'model' | 'timeoutMs' | 'api' | 'reasoningEffortWithTools'>;
}

/** What a new service is: a model and its backend, with the backend's key pasted once, if it needs one. */
export interface ServiceSetup {
  kind: 'model';
  config: ModelServiceConfig;
  backendKey?: string;
}

/** `POST /seller/offerings/test`: one call to the backend of a service not saved yet, with what to ask it. */
export interface TestCallRequest {
  setup: ServiceSetup;
  /** The question the call asks; a short one of the node's own by default. */
  inputs?: string;
}

/** What the test call came to. */
export interface TestCallResult {
  ok: boolean;
  latencyMs: number;
  /** The model's answer, cut short; empty when the call failed. */
  sample: string;
  /** The tokens the answer took, as the backend counted them. */
  size: { tokens?: number };
  /** Why it failed, in the backend's or the node's words, never its key. */
  problem?: string;
}

/** `POST /seller/offerings`: the service, and the epoch its offer is first published in, after the running one. */
export interface AddServiceRequest {
  setup: ServiceSetup;
  fromEpoch: number;
}

/** The question a test call asks by default. */
export const TEST_CALL_PROMPT = 'Reply with one short sentence: what can you help with?';
/** The most a test call's answer may take, in tokens, and how much of it the answer shows, in characters. */
const TEST_CALL_MAX_TOKENS = 64;
const SAMPLE_CHARS = 400;
const MAX_PROMPT_CHARS = 2_000;
const MAX_KEY_CHARS = 4_096;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The setup of a model service, checked field by field; any other kind of service is refused, for now. */
export function parseServiceSetup(raw: unknown): ServiceSetup {
  if (!isRecord(raw)) throw new PlanError('setup must be an object');
  if (raw.kind !== 'model') throw new PlanError('only a model service can be added on this node');
  const c = raw.config;
  if (!isRecord(c) || !isRecord(c.backend)) throw new PlanError('setup.config must be a model service with its backend');
  const b = c.backend;
  if (typeof c.model !== 'string' || c.model.trim() === '') throw new PlanError('setup.config.model must be the model\'s URN');
  if (typeof c.pricePerUnit !== 'string') throw new PlanError('setup.config.pricePerUnit must be a decimal string of wei per token');
  if (b.kind !== 'openai' && b.kind !== 'llamacpp') throw new PlanError('setup.config.backend.kind must be openai or llamacpp');
  if (typeof b.baseUrl !== 'string' || typeof b.model !== 'string') throw new PlanError('setup.config.backend must name its base URL and its model');
  if (b.api !== undefined && b.api !== 'chat-completions' && (b.api !== 'responses' || b.kind !== 'openai')) {
    throw new PlanError('setup.config.backend.api must be chat-completions or, for OpenAI, responses');
  }
  if (b.reasoningEffortWithTools !== undefined && (typeof b.reasoningEffortWithTools !== 'string' || !/^[a-z]{1,16}$/.test(b.reasoningEffortWithTools))) {
    throw new PlanError('setup.config.backend.reasoningEffortWithTools must name a reasoning effort');
  }
  if (c.provenance !== undefined && c.provenance !== 'weights-pinned' && c.provenance !== 'upstream-claimed') {
    throw new PlanError('setup.config.provenance must be weights-pinned or upstream-claimed');
  }
  // A key no header can carry is refused, and never quoted: an error sending it would quote it.
  if (raw.backendKey !== undefined && (typeof raw.backendKey !== 'string' || !isSendableKey(raw.backendKey.trim()) || raw.backendKey.length > MAX_KEY_CHARS)) {
    throw new PlanError("setup.backendKey must be the backend's key, in visible ASCII as a header carries it");
  }
  const config: ModelServiceConfig = {
    model: c.model,
    pricePerUnit: c.pricePerUnit,
    ...(c.capacity !== undefined ? { capacity: c.capacity as number } : {}),
    ...(c.provenance !== undefined ? { provenance: c.provenance as ModelServiceConfig['provenance'] } : {}),
    ...(c.tools !== undefined ? { tools: c.tools as boolean } : {}),
    backend: {
      kind: b.kind, baseUrl: b.baseUrl, model: b.model,
      ...(b.api !== undefined ? { api: b.api } : {}),
      ...(b.reasoningEffortWithTools !== undefined ? { reasoningEffortWithTools: b.reasoningEffortWithTools } : {}),
      ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs as number } : {}),
    },
  };
  return { kind: 'model', config, ...(typeof raw.backendKey === 'string' ? { backendKey: raw.backendKey.trim() } : {}) };
}

export function parseTestCall(body: unknown): { setup: ServiceSetup; prompt: string } {
  if (!isRecord(body)) throw new PlanError('the body must be a JSON object');
  if (body.inputs !== undefined && (typeof body.inputs !== 'string' || body.inputs.trim() === '' || body.inputs.length > MAX_PROMPT_CHARS)) {
    throw new PlanError(`inputs must be a question of at most ${MAX_PROMPT_CHARS} characters`);
  }
  return { setup: parseServiceSetup(body.setup), prompt: typeof body.inputs === 'string' ? body.inputs : TEST_CALL_PROMPT };
}

/** The request to add a service, listed from `fromEpoch`: an epoch after `runningEpoch`. */
export function parseAddService(body: unknown, runningEpoch: number): AddServiceRequest {
  if (!isRecord(body)) throw new PlanError('the body must be a JSON object');
  if (!Number.isSafeInteger(body.fromEpoch) || (body.fromEpoch as number) <= runningEpoch) {
    throw new PlanError(`fromEpoch must be an epoch after the running one, ${runningEpoch}: an offer prices this epoch and the next only`);
  }
  return { setup: parseServiceSetup(body.setup), fromEpoch: body.fromEpoch as number };
}

/** The backend's settings for a call: a time limit within what a seller's backend may take. */
function backendOf(config: ModelServiceConfig): ConnectorSettings {
  const timeoutMs = config.backend.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_BACKEND_TIMEOUT_MS) {
    throw new PlanError(`setup.config.backend.timeoutMs must be a whole number of milliseconds, from 1 to ${MAX_BACKEND_TIMEOUT_MS}`);
  }
  return { ...config.backend, timeoutMs };
}

/**
 * One call to the backend of a service not saved yet, as a buyer's would go, asking `prompt` for a short answer, with
 * the key pasted for it, which is kept nowhere. A backend that fails answers why, in its own words without the key.
 */
export async function testServiceCall(setup: ServiceSetup, prompt: string): Promise<TestCallResult> {
  let connector;
  try {
    connector = connectorOf(backendOf(setup.config), setup.backendKey === undefined ? {} : { apiKey: setup.backendKey });
  } catch (err) {
    if (err instanceof PlanError) throw err;
    return { ok: false, latencyMs: 0, sample: '', size: {}, problem: err instanceof Error ? err.message : String(err) };
  }
  const started = Date.now();
  try {
    const answer = await connector.complete({ messages: [{ role: 'user', content: prompt }], maxTokens: TEST_CALL_MAX_TOKENS });
    const text = answer.content ?? JSON.stringify(answer.tool_calls ?? []);
    return {
      ok: true,
      latencyMs: Date.now() - started,
      sample: text.length > SAMPLE_CHARS ? `${text.slice(0, SAMPLE_CHARS - 1)}…` : text,
      size: { tokens: answer.completionTokens },
    };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, sample: '', size: {}, problem: err instanceof Error ? err.message : String(err) };
  }
}

/** The settings entry a setup makes, listed from `fromEpoch`, naming the file its pasted key is kept in, if any. */
export function serviceEntryOf(setup: ServiceSetup, fromEpoch: number, keyFile?: string): SellerServiceConfig {
  const { backend, ...rest } = setup.config;
  return { ...rest, listFromEpoch: fromEpoch, backend: { ...backend, ...(keyFile !== undefined ? { apiKeyFile: keyFile } : {}) } };
}

/** `block` with the service added; the first service the block lists turns selling on. */
export function withAddedService(block: unknown, entry: SellerServiceConfig): MarketplaceConfig {
  const next: MarketplaceConfig = isRecord(block) ? structuredClone(block) as MarketplaceConfig : {};
  const seller = { ...next.seller };
  const first = (seller.services ?? []).length === 0 && ((seller as { calls?: unknown[] }).calls ?? []).length === 0;
  next.seller = { ...seller, ...(first ? { enabled: true } : {}), services: [...(seller.services ?? []), entry] };
  return next;
}

/**
 * A service saved to the node config that the running node does not serve yet: as it will be once the node restarts.
 * It has not run, so its backend is shown as any backend is before its first call, and no offer of it is listed yet.
 */
export function waitingServiceView(entry: SellerServiceConfig, now: number): OfferingDetail & { waitsForRestart: true } {
  const price = BigInt(entry.pricePerUnit);
  let host = '';
  try {
    host = new URL(entry.backend.baseUrl).host;
  } catch {
    // A base URL the node could not use: refused when the node starts.
  }
  return {
    serviceId: serviceIdOf(entry.model),
    kind: 'model',
    name: entry.model.slice(entry.model.lastIndexOf(':') + 1) || entry.model,
    target: entry.model,
    unit: 'token',
    listing: null,
    paused: false,
    backend: { state: 'up', host, checkedAt: now, lastAnsweredAt: null },
    tools: entry.tools ?? entry.backend.kind === 'openai',
    provenance: entry.provenance ?? (entry.backend.kind === 'llamacpp' ? 'weights-pinned' : 'upstream-claimed'),
    capacity: entry.capacity ?? null,
    timeoutMs: entry.backend.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS,
    ...amount('price', price),
    ...amount('nextPrice', price),
    standing: true,
    others: null,
    demand: { calls: 0, buyers: 0 },
    offer: null,
    waitsForRestart: true,
  };
}

/** The services the saved block lists that the running one does not: they wait for the node's restart. */
export function waitingServicesOf(running: unknown, saved: unknown, now: number): Array<OfferingDetail & { waitsForRestart: true }> {
  const servicesOf = (block: unknown): SellerServiceConfig[] => {
    const services = isRecord(block) && isRecord(block.seller) ? block.seller.services : undefined;
    return Array.isArray(services) ? services.filter((s): s is SellerServiceConfig => isRecord(s) && typeof s.model === 'string') : [];
  };
  const runs = new Set(servicesOf(running).map((s) => serviceIdOf(s.model)));
  return servicesOf(saved).filter((s) => !runs.has(serviceIdOf(s.model))).map((s) => waitingServiceView(s, now));
}
