// Public surface for route plugins. The only module a plugin imports from; breaking changes are semver-major.

export {
  jsonResponse,
  readBody,
  readBodyBuffer,
  MAX_BODY_BYTES,
  SMALL_BODY_BYTES,
} from './http-utils.js';

import type {
  AsyncPublisherAvailability,
  PublisherRuntime,
  PublisherState,
} from '../publisher-runner.js';
import type { PluginRouteAccess } from './route-access.js';
import { PublicRouteRequestContext, type RequestContext as DaemonRequestContext } from './routes/context.js';

/**
 * Plugin-only view of the canonical daemon context. The deprecated aliases are
 * materialized by the plugin dispatcher, so built-in routes cannot accidentally
 * treat them as independent lifecycle state.
 */
export type RequestContext = Omit<PublicRouteRequestContext, 'publisherState'> & {
  publisherState: PublisherState<PublisherRuntime>;
  /** Optional compatibility projection. Only accepted credentials are forwarded. */
  readonly requestIdentity?: {
    readonly credentialToken: string | undefined;
    readonly principal: PublicRouteRequestContext['authentication']['principal'];
  };
  /** @deprecated Use `actor.authentication.acceptedToken`. */
  readonly requestToken: string | undefined;
  /** @deprecated Use publisherState.runtime. */
  publisherRuntime: PublisherRuntime | null;
  /** @deprecated Use publisherState.availability. */
  publisherAvailability: AsyncPublisherAvailability;
};

export type { PluginRouteAccess } from './route-access.js';

export interface RoutePlugin {
  name: string;
  /**
   * The routes that callers other than the node operator may use, for example
   * `{ methods: 'GET', path: '/my-fork/items/:id', access: 'graphRead' }`. `handle` is called for an
   * agent-scoped token on these alone, and decides there what the caller may see or change
   * (`ctx.requestIdentity.principal`). Without `routes` the plugin answers the node operator only.
   */
  routes?: readonly PluginRouteAccess[];
  handle(ctx: RequestContext): Promise<void> | void;
}

// Copy only declared fields. Object spread on a daemon context would carry
// future internal properties and enumerable symbols across this boundary.
const publicFields = Object.freeze(Object.keys(new PublicRouteRequestContext()) as (keyof PublicRouteRequestContext)[]);

export function toPluginRequestContext(ctx: DaemonRequestContext): RequestContext {
  const fields: Partial<PublicRouteRequestContext> = {};
  for (const key of publicFields) {
    if (Object.hasOwn(ctx, key)) Reflect.set(fields, key, ctx[key]);
  }
  const { acceptedToken, principal } = ctx.actor.authentication;
  return {
    ...fields as PublicRouteRequestContext,
    requestIdentity: { credentialToken: acceptedToken, principal },
    requestToken: acceptedToken,
    publisherRuntime: ctx.publisherState.runtime,
    publisherAvailability: ctx.publisherState.availability,
  };
}
